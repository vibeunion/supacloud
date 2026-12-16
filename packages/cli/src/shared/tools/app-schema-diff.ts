import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import {
    compileDataCatalog,
    emitCatalogGrants,
    lintRlsIndexes,
    type DataCatalogDocument,
} from "@supacloud/compiler";
import {
    diffDataPlaneDdlArtifacts,
    diffPolicyRlsMigrationsAst,
    emitHybridSearchProjection,
    emitModelTriggers,
    emitOutboxProjection,
    emitPolicyRls,
    emitRealtimeProjection,
    emitRebacProjection,
    emitSoftDeleteProjection,
    emitStorageBucketRls,
    type DataPlaneDdlArtifact,
    type DeclarativeStorageBucketSpec,
} from "@supacloud/db";
import {
    buildMigrationCandidateSql,
    defaultSqlExprForField,
    extractCompoundIdFields,
    extractModelForeignKeys,
    sqlTypeForField,
    statementTargetsQualifiedTable,
    type ModelForeignKeySpec,
} from "./app-slice";

export interface ZModelSchemaDiffInput {
    readonly root: string;
    readonly zmodelPath?: string;
    readonly migrationsDir?: string;
    readonly policiesDir?: string;
    readonly includeAnon?: boolean;
    readonly emitRlsIndexes?: boolean;
    readonly emitTriggers?: boolean;
    readonly emitRealtime?: boolean;
    readonly emitStorageRls?: boolean;
    readonly emitHybridSearch?: boolean;
    readonly emitOutbox?: boolean;
    readonly emitSoftDelete?: boolean;
    readonly emitRebac?: boolean;
    readonly storageBuckets?: readonly DeclarativeStorageBucketSpec[];
    readonly outFile?: string;
    readonly write?: boolean;
}

export interface ZModelSchemaDiffResult {
    readonly ok: boolean;
    readonly hasChanges: boolean;
    readonly zmodelPath: string;
    readonly migrationsDir: string;
    readonly addedTables: readonly string[];
    readonly addedColumns: readonly string[];
    readonly addedPolicies: readonly string[];
    readonly updatedPolicies: readonly string[];
    readonly removedPolicies: readonly string[];
    readonly addedIndexes: readonly string[];
    readonly addedForeignKeys: readonly string[];
    readonly addedTriggers?: readonly string[];
    readonly updatedTriggers?: readonly string[];
    readonly addedRealtimePublications?: readonly string[];
    readonly addedHybridSearch?: readonly string[];
    readonly updatedHybridSearch?: readonly string[];
    readonly addedOutbox?: readonly string[];
    readonly updatedOutbox?: readonly string[];
    readonly addedSoftDelete?: readonly string[];
    readonly updatedSoftDelete?: readonly string[];
    readonly addedRebac?: readonly string[];
    readonly updatedRebac?: readonly string[];
    readonly reviewWarnings: readonly string[];
    readonly sql: string;
    readonly writtenFile?: string;
    readonly syncedTestFiles?: readonly string[];
}

interface ParsedTableState {
    readonly columns: Set<string>;
    readonly policies: Set<string>;
    readonly indexedColumns: Set<string>;
    readonly foreignKeys: Set<string>;
}

function insideRoot(root: string, relOrAbs: string, label: string): { abs: string; rel: string } {
    const normalizedRoot = resolve(root);
    const abs = resolve(normalizedRoot, relOrAbs);
    const rel = relative(normalizedRoot, abs).replaceAll("\\", "/");
    if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("/")) {
        throw new Error(`${label} must stay inside the project root: ${relOrAbs}`);
    }
    return { abs, rel };
}

function unquoteIdentifier(raw: string): string {
    const trimmed = raw.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
        return trimmed.slice(1, -1).replaceAll('""', '"');
    }
    return trimmed.toLowerCase();
}

function qualifyTable(schemaRaw: string | undefined, tableRaw: string): string {
    const schema = schemaRaw ? unquoteIdentifier(schemaRaw) : "public";
    const table = unquoteIdentifier(tableRaw);
    return `${schema}.${table}`;
}

function splitTopLevelCommas(body: string): string[] {
    const parts: string[] = [];
    let current = "";
    let parenDepth = 0;
    let quote: "'" | '"' | null = null;
    for (let i = 0; i < body.length; i += 1) {
        const ch = body[i]!;
        if (quote) {
            current += ch;
            if (ch === "'" && quote === "'" && body[i + 1] === "'") {
                current += "'";
                i += 1;
                continue;
            }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === "(") parenDepth += 1;
        else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
        else if (ch === "," && parenDepth === 0) {
            if (current.trim()) parts.push(current.trim());
            current = "";
            continue;
        }
        current += ch;
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
}

function findMatchingParen(source: string, openIndex: number): number {
    let depth = 0;
    let quote: "'" | '"' | null = null;
    for (let i = openIndex; i < source.length; i += 1) {
        const ch = source[i]!;
        if (quote) {
            if (ch === "'" && quote === "'" && source[i + 1] === "'") {
                i += 1;
                continue;
            }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            continue;
        }
        if (ch === "(") depth += 1;
        else if (ch === ")") {
            depth -= 1;
            if (depth === 0) return i;
        }
    }
    return -1;
}

const CONSTRAINT_START = /^(?:constraint|primary\s+key|foreign\s+key|unique|check|exclude|like)\b/i;

function scanMigrationsSqlState(sqlFiles: readonly { name: string; sql: string }[]): Map<string, ParsedTableState> {
    const tables = new Map<string, ParsedTableState>();
    const ensureTable = (key: string): ParsedTableState => {
        let entry = tables.get(key);
        if (!entry) {
            entry = {
                columns: new Set<string>(),
                policies: new Set<string>(),
                indexedColumns: new Set<string>(),
                foreignKeys: new Set<string>(),
            };
            tables.set(key, entry);
        }
        return entry;
    };

    const normalizeFkSignature = (cols: readonly string[], refSchema: string, refTable: string, refCols: readonly string[]): string =>
        `${cols.join(",")}->${refSchema}.${refTable}(${refCols.join(",")})`;

    for (const file of sqlFiles) {
        const sql = file.sql.replace(/--[^\n]*/g, "");

        const createTableRegex = /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\(/gi;
        for (const match of sql.matchAll(createTableRegex)) {
            const key = qualifyTable(match[1], match[2]!);
            const openParen = match.index + match[0].length - 1;
            const closeParen = findMatchingParen(sql, openParen);
            if (closeParen < 0) continue;
            const state = ensureTable(key);
            const body = sql.slice(openParen + 1, closeParen);
            for (const entry of splitTopLevelCommas(body)) {
                if (CONSTRAINT_START.test(entry)) {
                    const fkMatch = /foreign\s+key\s*\(([^)]+)\)\s*references\s+(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]+)\)/i.exec(entry);
                    if (fkMatch) {
                        const cols = fkMatch[1]!.split(",").map((c) => unquoteIdentifier(c));
                        const refQualified = qualifyTable(fkMatch[2], fkMatch[3]!);
                        const [refSchema, refTable] = refQualified.split(".") as [string, string];
                        const refCols = fkMatch[4]!.split(",").map((c) => unquoteIdentifier(c));
                        state.foreignKeys.add(normalizeFkSignature(cols, refSchema, refTable, refCols));
                    }
                    continue;
                }
                const colMatch = /^("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+/.exec(entry);
                if (colMatch?.[1]) {
                    state.columns.add(unquoteIdentifier(colMatch[1]));
                }
            }
        }

        const createIndexRegex = /create\s+(?:unique\s+)?index\s+(?:concurrently\s+)?(?:if\s+not\s+exists\s+)?(?:(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+)?on\s+(?:only\s+)?(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?:\s+using\s+[A-Za-z_][A-Za-z0-9_]*)?\s*\(([^)]+)\)/gi;
        for (const match of sql.matchAll(createIndexRegex)) {
            const key = qualifyTable(match[1], match[2]!);
            const state = ensureTable(key);
            const firstCol = match[3]!.split(",")[0]?.trim();
            if (firstCol && !firstCol.includes("(")) {
                state.indexedColumns.add(unquoteIdentifier(firstCol.split(/\s+/)[0]!));
            }
        }

        const alterFkRegex = /alter\s+table\s+(?:only\s+)?(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+add\s+(?:constraint\s+(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+)?foreign\s+key\s*\(([^)]+)\)\s*references\s+(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]+)\)/gi;
        for (const match of sql.matchAll(alterFkRegex)) {
            const key = qualifyTable(match[1], match[2]!);
            const cols = match[3]!.split(",").map((c) => unquoteIdentifier(c));
            const refQualified = qualifyTable(match[4], match[5]!);
            const [refSchema, refTable] = refQualified.split(".") as [string, string];
            const refCols = match[6]!.split(",").map((c) => unquoteIdentifier(c));
            ensureTable(key).foreignKeys.add(normalizeFkSignature(cols, refSchema, refTable, refCols));
        }

        const colDeltaRegex = /alter\s+table\s+(?:only\s+)?(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+(add|drop)\s+(?:column\s+)?(?:if\s+(?:not\s+)?exists\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)(?=\s|;|,|$)/gi;
        for (const match of sql.matchAll(colDeltaRegex)) {
            const action = match[3]!.toLowerCase();
            const colToken = match[4]!;
            if (/^(?:constraint|primary|unique|check|foreign)$/i.test(colToken)) continue;
            const key = qualifyTable(match[1], match[2]!);
            if (action === "add") {
                ensureTable(key).columns.add(unquoteIdentifier(colToken));
            } else {
                tables.get(key)?.columns.delete(unquoteIdentifier(colToken));
            }
        }

        const policyDeltaRegex = /(create|drop)\s+policy\s+(?:if\s+exists\s+)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+on\s+(?:("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\.)?("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)/gi;
        for (const match of sql.matchAll(policyDeltaRegex)) {
            const action = match[1]!.toLowerCase();
            const policyName = unquoteIdentifier(match[2]!);
            const key = qualifyTable(match[3], match[4]!);
            if (action === "create") {
                ensureTable(key).policies.add(policyName);
            } else {
                tables.get(key)?.policies.delete(policyName);
            }
        }
    }

    return tables;
}

function splitPolicyStatementBlocks(statements: readonly string[], qualifiedTarget: string): Array<{
    readonly policyName?: string;
    readonly statement: string;
}> {
    const blocks: Array<{ readonly policyName?: string; readonly statement: string }> = [];
    for (const stmt of statements) {
        if (!stmt.includes(qualifiedTarget)) continue;
        const match = /create\s+policy\s+("[^"]+"|[A-Za-z_][A-Za-z0-9_]*)\s+on\s+/i.exec(stmt);
        blocks.push({
            ...(match?.[1] ? { policyName: unquoteIdentifier(match[1]) } : {}),
            statement: stmt,
        });
    }
    return blocks;
}

function migrationTimestamp(): string {
    return new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

function modelTableKey(model: Pick<DataCatalogDocument["models"][number], "schema" | "table">): string {
    const schema = model.schema || "public";
    return `${schema.toLowerCase()}.${model.table.toLowerCase()}`;
}

/**
 * Topologically orders ZModel entities so referenced parent tables precede referencing child tables.
 * Any remaining cycle participants preserve deterministic input order after acyclic layers.
 */
function sortModelsByForeignKeyOrder(
    models: readonly DataCatalogDocument["models"][number][],
    fksByModelKey: ReadonlyMap<string, readonly ModelForeignKeySpec[]>,
): DataCatalogDocument["models"][number][] {
    const byKey = new Map<string, DataCatalogDocument["models"][number]>();
    const indegree = new Map<string, number>();
    const childrenByParent = new Map<string, string[]>();

    for (const model of models) {
        const key = modelTableKey(model);
        byKey.set(key, model);
        indegree.set(key, 0);
        childrenByParent.set(key, []);
    }

    for (const model of models) {
        const childKey = modelTableKey(model);
        const fks = fksByModelKey.get(childKey) ?? [];
        const uniqueParents = new Set<string>();
        for (const fk of fks) {
            const parentKey = `${fk.refSchema.toLowerCase()}.${fk.refTable.toLowerCase()}`;
            if (parentKey !== childKey && byKey.has(parentKey)) {
                uniqueParents.add(parentKey);
            }
        }
        for (const parentKey of uniqueParents) {
            childrenByParent.get(parentKey)?.push(childKey);
            indegree.set(childKey, (indegree.get(childKey) ?? 0) + 1);
        }
    }

    const queue: string[] = [];
    for (const model of models) {
        const key = modelTableKey(model);
        if ((indegree.get(key) ?? 0) === 0) {
            queue.push(key);
        }
    }

    const ordered: DataCatalogDocument["models"][number][] = [];
    const emitted = new Set<string>();
    for (let idx = 0; idx < queue.length; idx += 1) {
        const currentKey = queue[idx];
        if (!currentKey) continue;
        const currentModel = byKey.get(currentKey);
        if (!currentModel || emitted.has(currentKey)) continue;
        emitted.add(currentKey);
        ordered.push(currentModel);
        for (const childKey of childrenByParent.get(currentKey) ?? []) {
            const nextDeg = (indegree.get(childKey) ?? 0) - 1;
            indegree.set(childKey, nextDeg);
            if (nextDeg === 0) {
                queue.push(childKey);
            }
        }
    }

    // Deterministic fallback for foreign-key cycles so no active model is dropped.
    for (const model of models) {
        const key = modelTableKey(model);
        if (!emitted.has(key)) {
            emitted.add(key);
            ordered.push(model);
        }
    }
    return ordered;
}

/**
 * Compares `zenstack/schema.zmodel` against forward SQL files in `supabase/migrations/`
 * (or `migrations/`) and emits forward-only additive DDL + RLS policies. Never drops
 * existing tables or columns automatically; removed items produce explicit review warnings.
 */
export async function computeZModelSchemaDiff(input: ZModelSchemaDiffInput): Promise<ZModelSchemaDiffResult> {
    const root = resolve(input.root);
    const zmodelRelInput = input.zmodelPath?.trim() || "zenstack/schema.zmodel";
    const zmodel = insideRoot(root, zmodelRelInput, "--zmodel");
    if (!existsSync(zmodel.abs)) {
        throw new Error(`ZenStack schema not found: ${zmodel.rel}`);
    }

    const defaultMigrationsRel = existsSync(resolve(root, "supabase/migrations"))
        ? "supabase/migrations"
        : existsSync(resolve(root, "migrations"))
            ? "migrations"
            : "supabase/migrations";
    const migrationsRelInput = input.migrationsDir?.trim() || defaultMigrationsRel;
    const migrationsDirInfo = insideRoot(root, migrationsRelInput, "--migrations-dir");

    const source = await readFile(zmodel.abs, "utf8");
    const catalog: DataCatalogDocument = await compileDataCatalog({
        source,
        schemaPath: zmodel.rel,
        restExecution: "postrust",
    });

    const customPoliciesSql: Record<string, string> = {};
    const policiesRel = input.policiesDir?.trim() || "db/policies";
    const policiesInfo = insideRoot(root, policiesRel, "--policies-dir");
    if (existsSync(policiesInfo.abs)) {
        const policyFiles = (await readdir(policiesInfo.abs))
            .filter((name) => name.endsWith(".sql"))
            .sort();
        for (const name of policyFiles) {
            const rawText = await readFile(resolve(policiesInfo.abs, name), "utf8");
            const base = name.slice(0, -4);
            const tableKey = base.includes(".") ? base : `public.${base}`;
            customPoliciesSql[tableKey] = rawText;
        }
    }

    const probeAnon = emitPolicyRls(source, {
        roles: ["anon", "authenticated"],
        ...(Object.keys(customPoliciesSql).length > 0 ? { customPoliciesSql } : {}),
    });
    const shouldIncludeAnon = input.includeAnon === true
        || (input.includeAnon !== false && probeAnon.policies.some((p) => p.role === "anon"));

    const grants = await emitCatalogGrants(source, {
        role: "authenticated",
        ...(shouldIncludeAnon ? { includeAnon: true } : {}),
        forceRls: true,
        ...(Object.keys(customPoliciesSql).length > 0 ? { customPoliciesSql } : {}),
    });
    const enumValues = new Map<string, readonly string[]>(
        catalog.enums.map((e) => [e.name, e.values.map((v) => v.value)]),
    );

    const migrationSqlFiles: Array<{ name: string; sql: string }> = [];
    if (existsSync(migrationsDirInfo.abs)) {
        const entries = (await readdir(migrationsDirInfo.abs))
            .filter((name) => name.endsWith(".sql"))
            .sort();
        for (const name of entries) {
            migrationSqlFiles.push({
                name,
                sql: await readFile(resolve(migrationsDirInfo.abs, name), "utf8"),
            });
        }
    }

    const rebacOut = input.emitRebac !== false ? emitRebacProjection(source) : null;
    const rebacRlsTables = new Set<string>();
    if (rebacOut) {
        for (const dom of rebacOut.domains) {
            if (dom.rlsPolicies && dom.rlsPolicies.length > 0) {
                rebacRlsTables.add(`${(dom.tableSchema ?? "public").toLowerCase()}.${dom.table.toLowerCase()}`);
            }
        }
    }

    const existingState = scanMigrationsSqlState(migrationSqlFiles);
    const existingManagedTables = new Set<string>();
    for (const model of catalog.models) {
        if (model.ignored) continue;
        const k = modelTableKey(model);
        if (existingState.has(k) && !rebacRlsTables.has(k)) existingManagedTables.add(k);
    }
    const astRlsDiff = await diffPolicyRlsMigrationsAst(
        grants,
        migrationSqlFiles.map((f) => f.sql),
        { managedTables: existingManagedTables },
    );

    const addedTables: string[] = [];
    const addedColumns: string[] = [];
    const addedPolicies: string[] = [];
    const updatedPolicies: string[] = [];
    const removedPolicies: string[] = [];
    const addedIndexes: string[] = [];
    const addedForeignKeys: string[] = [];
    const reviewWarnings: string[] = [];
    let hasRlsAclChanges = false;
    const chunks: string[] = [];
    const addedFieldsByTable = new Map<string, readonly DiffScalarField[]>();
    let emittedRolePreambles = false;

    const activeModels = catalog.models.filter((m) => !m.ignored);
    const activeTableKeys = new Set<string>();
    const fksByModelKey = new Map<string, readonly ModelForeignKeySpec[]>();
    for (const model of activeModels) {
        const key = modelTableKey(model);
        activeTableKeys.add(key);
        fksByModelKey.set(key, extractModelForeignKeys(source, catalog, model.name));
    }

    const orderedModels = sortModelsByForeignKeyOrder(activeModels, fksByModelKey);
    const emittedTables = new Set<string>(existingState.keys());
    const deferredFkLines: string[] = [];
    const deferredPolicyLines: string[] = [];
    const hybridOut = input.emitHybridSearch !== false ? emitHybridSearchProjection(source) : null;
    const hybridManagedColsByTable = new Map<string, readonly string[]>();
    if (hybridOut) {
        for (const hModel of hybridOut.models) {
            const hKey = `${(hModel.schema || "public").toLowerCase()}.${hModel.table.toLowerCase()}`;
            hybridManagedColsByTable.set(hKey, [
                hModel.embeddingColumn.toLowerCase(),
                hModel.searchTextColumn.toLowerCase(),
            ]);
        }
    }

    for (const model of orderedModels) {
        const schema = model.schema || "public";
        const key = modelTableKey(model);

        const existing = existingState.get(key);
        const compoundIdFields = extractCompoundIdFields(source, model.name);
        const foreignKeys = fksByModelKey.get(key) ?? [];
        const scalarFields = model.fields.filter((f) => !f.ignored && f.kind !== "relation");
        if (!existing) {
            addedTables.push(`${schema}.${model.table}`);
            const newTableIndexed = new Set<string>();
            if (scalarFields.some((f) => f.column === "tenant_id")) {
                addedIndexes.push(`${schema}.${model.table}.tenant_id`);
                newTableIndexed.add("tenant_id");
            }
            if (input.emitRlsIndexes) {
                const tablePolicies = grants.policies.filter((p) => p.schema === schema && p.table === model.table);
                const rlsDiags = lintRlsIndexes({ zmodelText: source, policies: tablePolicies });
                for (const diag of rlsDiags) {
                    const colMatch = /filters by "([^"]+)"/.exec(diag.message);
                    const col = colMatch?.[1];
                    if (col && !newTableIndexed.has(col)) {
                        newTableIndexed.add(col);
                        addedIndexes.push(`${schema}.${model.table}.${col}`);
                    }
                }
            }
            const inlineFks: ModelForeignKeySpec[] = [];
            for (const fk of foreignKeys) {
                addedForeignKeys.push(`${schema}.${model.table}(${fk.columns.join(",")})->${fk.refSchema}.${fk.refTable}(${fk.refColumns.join(",")})`);
                const refKey = `${fk.refSchema.toLowerCase()}.${fk.refTable.toLowerCase()}`;
                if (refKey === key || emittedTables.has(refKey) || !activeTableKeys.has(refKey)) {
                    inlineFks.push(fk);
                } else {
                    const conName = `fk_${model.table}_${fk.columns.join("_")}`.slice(0, 63);
                    const fkColsSql = fk.columns.map((c) => `"${c}"`).join(", ");
                    const refColsSql = fk.refColumns.map((c) => `"${c}"`).join(", ");
                    const qualifiedTarget = `"${schema}"."${model.table}"`;
                    deferredFkLines.push(
                        `do $$ begin`,
                        `  if not exists (select 1 from pg_constraint where conname = '${conName.replaceAll("'", "''")}') then`,
                        `    alter table ${qualifiedTarget} add constraint "${conName}" foreign key (${fkColsSql}) references "${fk.refSchema}"."${fk.refTable}" (${refColsSql});`,
                        `  end if;`,
                        `end $$;`,
                    );
                }
            }
            const qualifiedNewTarget = `"${schema}"."${model.table}"`;
            const tableOnlyGrants = grants.statements.filter((s) => statementTargetsQualifiedTable(s, qualifiedNewTarget));
            const inlineGrants: string[] = [];
            for (let gIdx = 0; gIdx < tableOnlyGrants.length; gIdx += 1) {
                const stmt = tableOnlyGrants[gIdx]!;
                const nextStmt = tableOnlyGrants[gIdx + 1];
                const checkUnemittedFrom = (sqlText: string): boolean => {
                    for (const refMatch of sqlText.matchAll(/\bFROM\s+"([^"]+)"\."([^"]+)"/gi)) {
                        const refKey = `${refMatch[1]!.toLowerCase()}.${refMatch[2]!.toLowerCase()}`;
                        if (refKey !== key && activeTableKeys.has(refKey) && !emittedTables.has(refKey)) {
                            return true;
                        }
                    }
                    return false;
                };
                if (/^DROP\s+POLICY\b/i.test(stmt) && nextStmt && /^CREATE\s+POLICY\b/i.test(nextStmt) && checkUnemittedFrom(nextStmt)) {
                    deferredPolicyLines.push(stmt, nextStmt);
                    gIdx += 1;
                    continue;
                }
                if (/^CREATE\s+POLICY\b/i.test(stmt) && checkUnemittedFrom(stmt)) {
                    deferredPolicyLines.push(stmt);
                    continue;
                }
                inlineGrants.push(stmt);
            }
            let candidateSql = buildMigrationCandidateSql(model, inlineGrants, compoundIdFields, enumValues, { foreignKeys: inlineFks }).trimEnd();
            if (input.emitRlsIndexes) {
                const extraIdxLines: string[] = [];
                for (const idxKey of addedIndexes) {
                    const prefix = `${schema}.${model.table}.`;
                    if (!idxKey.startsWith(prefix)) continue;
                    const col = idxKey.slice(prefix.length);
                    if (col === "tenant_id") continue;
                    extraIdxLines.push(`create index if not exists "idx_${model.table}_${col}_rls" on "${schema}"."${model.table}" ("${col}");`);
                }
                if (extraIdxLines.length > 0) {
                    candidateSql = `${candidateSql}\n${extraIdxLines.join("\n")}`;
                }
            }
            chunks.push(candidateSql);
            emittedTables.add(key);
            continue;
        }

        const qualifiedTarget = `"${schema}"."${model.table}"`;
        const modelCols = new Set([
            ...scalarFields.map((f) => f.column.toLowerCase()),
            ...(hybridManagedColsByTable.get(key) ?? []),
        ]);

        const alterLines: string[] = [];
        const modelAddedFields: Array<typeof scalarFields[number]> = [];
        for (const field of scalarFields) {
            const colLower = field.column.toLowerCase();
            if (existing.columns.has(colLower)) continue;
            addedColumns.push(`${schema}.${model.table}.${field.column}`);
            modelAddedFields.push(field);
            const baseSql = sqlTypeForField(field);
            const sqlType = field.array ? `${baseSql}[]` : baseSql;
            const defaultClause = defaultSqlExprForField(field, enumValues);
            if (!field.optional && !defaultClause) {
                reviewWarnings.push(
                    `Column ${schema}.${model.table}.${field.column} is required without a default; review backfill before adding NOT NULL`,
                );
                alterLines.push(
                    `-- REVIEW REQUIRED: non-nullable column added without default; backfill existing rows before tightening constraint`,
                    `alter table ${qualifiedTarget} add column if not exists "${field.column}" ${sqlType};`,
                );
            } else {
                const nullability = field.optional ? "" : " not null";
                alterLines.push(
                    `alter table ${qualifiedTarget} add column if not exists "${field.column}" ${sqlType}${nullability}${defaultClause};`,
                );
            }
        }

        for (const existingCol of [...existing.columns].sort()) {
            if (!modelCols.has(existingCol)) {
                const warning = `Column ${schema}.${model.table}.${existingCol} exists in migrations but was removed from ZModel ${model.name}; not auto-dropped`;
                reviewWarnings.push(warning);
                alterLines.push(`-- REVIEW REQUIRED: ${warning}`);
            }
        }

        if (modelCols.has("tenant_id") && !existing.indexedColumns.has("tenant_id")) {
            addedIndexes.push(`${schema}.${model.table}.tenant_id`);
            existing.indexedColumns.add("tenant_id");
            alterLines.push(`create index if not exists "idx_${model.table}_tenant_id" on ${qualifiedTarget} ("tenant_id");`);
        }
        if (input.emitRlsIndexes) {
            const tablePolicies = grants.policies.filter((p) => p.schema === schema && p.table === model.table);
            const allMigSql = migrationSqlFiles.map((f) => f.sql).join("\n");
            const rlsDiags = lintRlsIndexes({
                zmodelText: source,
                policies: tablePolicies,
                indexSql: allMigSql,
            });
            for (const diag of rlsDiags) {
                const colMatch = /filters by "([^"]+)"/.exec(diag.message);
                const col = colMatch?.[1];
                if (col && !existing.indexedColumns.has(col.toLowerCase())) {
                    existing.indexedColumns.add(col.toLowerCase());
                    addedIndexes.push(`${schema}.${model.table}.${col}`);
                    alterLines.push(`create index if not exists "idx_${model.table}_${col}_rls" on ${qualifiedTarget} ("${col}");`);
                }
            }
        }

        for (const fk of foreignKeys) {
            const sig = `${fk.columns.join(",").toLowerCase()}->${fk.refSchema.toLowerCase()}.${fk.refTable.toLowerCase()}(${fk.refColumns.join(",").toLowerCase()})`;
            if (existing.foreignKeys.has(sig)) continue;
            addedForeignKeys.push(`${schema}.${model.table}(${fk.columns.join(",")})->${fk.refSchema}.${fk.refTable}(${fk.refColumns.join(",")})`);
            const conName = `fk_${model.table}_${fk.columns.join("_")}`.slice(0, 63);
            const fkColsSql = fk.columns.map((c) => `"${c}"`).join(", ");
            const refColsSql = fk.refColumns.map((c) => `"${c}"`).join(", ");
            alterLines.push(
                `do $$ begin`,
                `  if not exists (select 1 from pg_constraint where conname = '${conName.replaceAll("'", "''")}') then`,
                `    alter table ${qualifiedTarget} add constraint "${conName}" foreign key (${fkColsSql}) references "${fk.refSchema}"."${fk.refTable}" (${refColsSql});`,
                `  end if;`,
                `end $$;`,
            );
        }

        // Collect AST-diffed RLS policy, column REVOKE, GRANT, and stale-policy statements for this existing table
        const tablePrefix = `${schema}.${model.table}:`;
        for (const p of astRlsDiff.addedPolicies) {
            if (p.startsWith(tablePrefix)) addedPolicies.push(p);
        }
        for (const p of astRlsDiff.updatedPolicies) {
            if (p.startsWith(tablePrefix)) updatedPolicies.push(p);
        }
        for (const p of astRlsDiff.removedPolicies) {
            if (p.startsWith(tablePrefix)) removedPolicies.push(p);
        }
        for (const w of astRlsDiff.reviewWarnings) {
            if (w.includes(`on ${schema}.${model.table} `)) reviewWarnings.push(w);
        }

        const tableRlsDeltaLines: string[] = [];
        for (let idx = 0; idx < astRlsDiff.statements.length; idx += 1) {
            const stmt = astRlsDiff.statements[idx]!;
            if (stmt.startsWith("-- REVIEW REQUIRED:")) {
                if (stmt.includes(`on ${schema}.${model.table} `)) {
                    tableRlsDeltaLines.push(stmt);
                }
                continue;
            }
            if (statementTargetsQualifiedTable(stmt, qualifiedTarget)) {
                tableRlsDeltaLines.push(stmt);
                hasRlsAclChanges = true;
            }
        }
        if (tableRlsDeltaLines.length > 0) {
            if (!emittedRolePreambles) {
                const rolePreambles = astRlsDiff.statements.filter((s) => s.startsWith("DO $supacloud_policy_rls$"));
                alterLines.push(...rolePreambles);
                emittedRolePreambles = true;
            }
            alterLines.push(...tableRlsDeltaLines);
        }

        if (alterLines.length > 0) {
            chunks.push(`-- Forward delta for ZModel ${model.name} (${schema}.${model.table})\n${alterLines.join("\n")}`);
        }
        if (modelAddedFields.length > 0) {
            addedFieldsByTable.set(model.table, modelAddedFields);
        }
    }

    if (deferredFkLines.length > 0) {
        chunks.push(`-- Deferred cyclic foreign keys\n${deferredFkLines.join("\n")}`);
    }
    if (deferredPolicyLines.length > 0) {
        chunks.push(`-- Deferred cross-table RLS policies\n${deferredPolicyLines.join("\n")}`);
    }

    const migrationSqlTexts = migrationSqlFiles.map((f) => f.sql);
    const desiredDdlArtifacts: DataPlaneDdlArtifact[] = [];
    const addedTriggers: string[] = [];
    const updatedTriggers: string[] = [];
    const addedRealtimePublications: string[] = [];
    const addedHybridSearch: string[] = [];
    const updatedHybridSearch: string[] = [];
    const addedOutbox: string[] = [];
    const updatedOutbox: string[] = [];
    const addedSoftDelete: string[] = [];
    const updatedSoftDelete: string[] = [];
    const addedRebac: string[] = [];
    const updatedRebac: string[] = [];
    let rebacSchemaPrefix: string | undefined;

    if (input.emitTriggers !== false) {
        const triggersOut = emitModelTriggers(source);
        if (triggersOut.auditedTables.length > 0) {
            activeTableKeys.add("public.supacloud_audit_logs");
        }
        desiredDdlArtifacts.push(...triggersOut.ddlArtifacts);
    }

    if (hybridOut) {
        desiredDdlArtifacts.push(...hybridOut.ddlArtifacts);
    }

    if (input.emitOutbox !== false) {
        const outboxOut = emitOutboxProjection(source);
        if (outboxOut.models.length > 0) {
            activeTableKeys.add("public.supacloud_outbox_events");
        }
        desiredDdlArtifacts.push(...outboxOut.ddlArtifacts);
    }

    if (input.emitSoftDelete !== false) {
        const softDelOut = emitSoftDeleteProjection(source);
        desiredDdlArtifacts.push(...softDelOut.ddlArtifacts);
    }

    if (rebacOut) {
        rebacSchemaPrefix = `${rebacOut.schema.toLowerCase()}.`;
        activeTableKeys.add(`${rebacOut.schema.toLowerCase()}.supacloud_memberships`);
        activeTableKeys.add(`${rebacOut.schema.toLowerCase()}.supacloud_resource_grants`);
        activeTableKeys.add(`${rebacOut.schema.toLowerCase()}.supacloud_access_requests`);
        desiredDdlArtifacts.push(...rebacOut.ddlArtifacts);
    }

    if (input.emitRealtime !== false) {
        const rtOut = emitRealtimeProjection(source);
        desiredDdlArtifacts.push(...rtOut.ddlArtifacts);
        if (rtOut.channelPolicies.policies.length > 0) {
            const rtRlsDiff = await diffPolicyRlsMigrationsAst(
                rtOut.channelPolicies,
                migrationSqlTexts,
                { managedTables: new Set(["realtime.messages"]) },
            );
            if (rtRlsDiff.hasChanges) {
                addedPolicies.push(...rtRlsDiff.addedPolicies);
                updatedPolicies.push(...rtRlsDiff.updatedPolicies);
                removedPolicies.push(...rtRlsDiff.removedPolicies);
                reviewWarnings.push(...rtRlsDiff.reviewWarnings);
                chunks.push(`-- Declarative Realtime channel RLS\n${rtRlsDiff.statements.join("\n")}`);
            }
        }
    }

    if (input.emitStorageRls !== false) {
        let storageBuckets: readonly DeclarativeStorageBucketSpec[] | undefined = input.storageBuckets;
        if (!storageBuckets) {
            const supacloudJsonPath = join(root, "supacloud.json");
            if (existsSync(supacloudJsonPath)) {
                try {
                    const rawJson = (await readFile(supacloudJsonPath, "utf8")).replace(/^\s*\/\/.*$/gm, "");
                    const parsed = JSON.parse(rawJson) as { storage?: { buckets?: readonly DeclarativeStorageBucketSpec[] } };
                    if (Array.isArray(parsed.storage?.buckets)) {
                        storageBuckets = parsed.storage.buckets.filter(
                            (b) => Boolean(b && typeof b.id === "string" && (b.pathPattern || b.rls)),
                        );
                    }
                } catch {
                    // Malformed supacloud.json is reported by configuration validation.
                }
            }
        }
        if (storageBuckets && storageBuckets.length > 0) {
            const storageOut = emitStorageBucketRls(storageBuckets, { emitBucketSeeds: true });
            desiredDdlArtifacts.push(...storageOut.ddlArtifacts);
            if (storageOut.policies.policies.length > 0) {
                const storageRlsDiff = await diffPolicyRlsMigrationsAst(
                    storageOut.policies,
                    migrationSqlTexts,
                    { managedTables: new Set(["storage.objects"]) },
                );
                if (storageRlsDiff.hasChanges) {
                    addedPolicies.push(...storageRlsDiff.addedPolicies);
                    updatedPolicies.push(...storageRlsDiff.updatedPolicies);
                    removedPolicies.push(...storageRlsDiff.removedPolicies);
                    reviewWarnings.push(...storageRlsDiff.reviewWarnings);
                    chunks.push(`-- Declarative Storage Bucket RLS\n${storageRlsDiff.statements.join("\n")}`);
                }
            }
        }
    }

    if (desiredDdlArtifacts.length > 0) {
        const ddlDiff = diffDataPlaneDdlArtifacts(desiredDdlArtifacts, migrationSqlTexts);
        if (ddlDiff.hasChanges) {
            for (const id of ddlDiff.addedArtifactIds) {
                if (id.startsWith("trigger:") || id.startsWith("audit_table:")) addedTriggers.push(id);
                else if (id.startsWith("realtime_publication:") || id.startsWith("replica_identity:")) addedRealtimePublications.push(id);
                else if (id.startsWith("extension:") || id.startsWith("hybrid_")) addedHybridSearch.push(id);
                else if (id.startsWith("outbox")) addedOutbox.push(id);
                else if (id.startsWith("soft_delete")) addedSoftDelete.push(id);
                else if (id.startsWith("rebac_")) addedRebac.push(id);
            }
            for (const id of ddlDiff.updatedArtifactIds) {
                if (id.startsWith("trigger:")) updatedTriggers.push(id);
                else if (id.startsWith("hybrid_")) updatedHybridSearch.push(id);
                else if (id.startsWith("outbox")) updatedOutbox.push(id);
                else if (id.startsWith("soft_delete")) updatedSoftDelete.push(id);
                else if (id.startsWith("rebac_")) updatedRebac.push(id);
            }
            chunks.push(`-- Declarative triggers, audit infrastructure, Outbox, Soft-Delete, ReBAC, Hybrid Search, Realtime & Storage seeds\n${ddlDiff.statements.join("\n")}`);
        }
    }

    for (const existingTable of [...existingState.keys()].sort()) {
        if (
            existingTable.startsWith("supacloud_commands.")
            || existingTable.startsWith("auth.")
            || existingTable.startsWith("storage.")
            || existingTable.startsWith("realtime.")
            || (rebacSchemaPrefix !== undefined && existingTable.startsWith(rebacSchemaPrefix))
            || existingTable.endsWith(".supacloud_memberships")
            || existingTable.endsWith(".supacloud_resource_grants")
            || existingTable.endsWith(".supacloud_access_requests")
            || existingTable === "public.supacloud_audit_logs"
            || existingTable === "public.supacloud_outbox_events"
        ) {
            continue;
        }
        if (!activeTableKeys.has(existingTable)) {
            const warning = `Table ${existingTable} exists in migrations but is absent from ${zmodel.rel}; not auto-dropped`;
            reviewWarnings.push(warning);
            chunks.push(`-- REVIEW REQUIRED: ${warning}`);
        }
    }

    const sql = chunks.length > 0
        ? `-- Forward schema diff derived from ${zmodel.rel}\n\n${chunks.join("\n\n")}\n`
        : "";
    const hasChanges = addedTables.length > 0
        || addedColumns.length > 0
        || addedPolicies.length > 0
        || updatedPolicies.length > 0
        || removedPolicies.length > 0
        || hasRlsAclChanges
        || addedIndexes.length > 0
        || addedForeignKeys.length > 0
        || addedTriggers.length > 0
        || updatedTriggers.length > 0
        || addedRealtimePublications.length > 0
        || addedHybridSearch.length > 0
        || updatedHybridSearch.length > 0
        || addedOutbox.length > 0
        || updatedOutbox.length > 0
        || addedSoftDelete.length > 0
        || updatedSoftDelete.length > 0
        || addedRebac.length > 0
        || updatedRebac.length > 0
        || chunks.length > 0;

    let writtenFile: string | undefined;
    let syncedTestFiles: string[] = [];
    if (input.write && hasChanges && sql) {
        const targetRel = input.outFile?.trim()
            ? input.outFile.trim()
            : `${migrationsDirInfo.rel}/${migrationTimestamp()}_zmodel_diff.sql`;
        const targetInfo = insideRoot(root, targetRel, "--out-file");
        await mkdir(dirname(targetInfo.abs), { recursive: true });
        await writeFile(targetInfo.abs, sql, "utf8");
        writtenFile = targetInfo.rel;
        if (addedFieldsByTable.size > 0) {
            syncedTestFiles = await syncFeatureTestDefaults(root, addedFieldsByTable, enumValues);
        }
    }

    return {
        ok: true,
        hasChanges,
        zmodelPath: zmodel.rel,
        migrationsDir: migrationsDirInfo.rel,
        addedTables,
        addedColumns,
        addedPolicies,
        updatedPolicies,
        removedPolicies,
        addedIndexes,
        addedForeignKeys,
        ...(addedTriggers.length > 0 ? { addedTriggers } : {}),
        ...(updatedTriggers.length > 0 ? { updatedTriggers } : {}),
        ...(addedRealtimePublications.length > 0 ? { addedRealtimePublications } : {}),
        ...(addedHybridSearch.length > 0 ? { addedHybridSearch } : {}),
        ...(updatedHybridSearch.length > 0 ? { updatedHybridSearch } : {}),
        ...(addedOutbox.length > 0 ? { addedOutbox } : {}),
        ...(updatedOutbox.length > 0 ? { updatedOutbox } : {}),
        ...(addedSoftDelete.length > 0 ? { addedSoftDelete } : {}),
        ...(updatedSoftDelete.length > 0 ? { updatedSoftDelete } : {}),
        ...(addedRebac.length > 0 ? { addedRebac } : {}),
        ...(updatedRebac.length > 0 ? { updatedRebac } : {}),
        reviewWarnings,
        sql,
        ...(writtenFile ? { writtenFile } : {}),
        ...(syncedTestFiles.length > 0 ? { syncedTestFiles } : {}),
    };
}

type DiffScalarField = {
    readonly name: string;
    readonly kind: string;
    readonly typeName: string;
    readonly optional: boolean;
    readonly array: boolean;
};

function tsDefaultLiteralForAddedField(field: DiffScalarField, enumValues: ReadonlyMap<string, readonly string[]>): string {
    if (field.optional) return "null";
    if (field.array) return "[]";
    if (field.kind === "enum") {
        return JSON.stringify(enumValues.get(field.typeName)?.[0] ?? "draft");
    }
    switch (field.typeName) {
        case "Int":
        case "Float":
            return "0";
        case "BigInt":
            return "0n";
        case "Decimal":
            return JSON.stringify("0");
        case "Boolean":
            return "false";
        case "DateTime":
            return JSON.stringify("2026-01-01T00:00:00.000Z");
        case "Json":
            return "{}";
        default:
            return JSON.stringify("sample");
    }
}

async function syncFeatureTestDefaults(
    root: string,
    addedFieldsByTable: ReadonlyMap<string, readonly DiffScalarField[]>,
    enumValues: ReadonlyMap<string, readonly string[]>,
): Promise<string[]> {
    const synced: string[] = [];
    for (const [table, fields] of addedFieldsByTable.entries()) {
        const slug = table.toLowerCase().replaceAll("_", "-");
        const rel = `src/features/${slug}/${slug}.test.ts`;
        const abs = join(root, rel);
        if (!existsSync(abs)) continue;
        const original = await readFile(abs, "utf8");
        const match = /(const\s+SAMPLE_DEFAULTS(?:\s*:\s*[^=]+)?=\s*\{)([^}]*)(\};)/.exec(original);
        if (!match) continue;
        const prefix = match[1]!;
        let body = match[2]!;
        const suffix = match[3]!;
        let changed = false;
        for (const field of fields) {
            const keyPattern = new RegExp(`(?:^|[,{\\s])["']?${field.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?\\s*:`);
            if (keyPattern.test(body)) continue;
            const trimmedEnd = body.trimEnd();
            const needsComma = trimmedEnd.length > 0 && !trimmedEnd.endsWith(",");
            const literal = tsDefaultLiteralForAddedField(field, enumValues);
            body = `${trimmedEnd}${needsComma ? "," : ""} ${JSON.stringify(field.name)}: ${literal} `;
            changed = true;
        }
        if (changed) {
            const updated = original.slice(0, match.index) + `${prefix}${body}${suffix}` + original.slice(match.index + match[0].length);
            await writeFile(abs, updated, "utf8");
            synced.push(rel);
        }
    }
    return synced;
}

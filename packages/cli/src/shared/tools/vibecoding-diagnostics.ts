import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
    analyzeProject,
    compileDataCatalog,
    compileOptionsFromConfig,
    compileProject,
    diffDataCatalogSchema,
    emitCatalogGrants,
    generateJobInfrastructureFromGraph,
    lintRlsIndexes,
    loadSupacloudConfig,
    mergeDeployManifestIntoSupacloudJson,
    parseDataCatalogDocument,
    projectSupacloudDeployManifestFromGraph,
    resolveSupacloudConfig,
} from "@supacloud/compiler";
import {
    diffPolicyRlsMigrationsAst,
    emitPolicyRls,
} from "@supacloud/db";
import { syncSliceDbModulesContent } from "./app-slice";

export type VibecodingDiagnosticCategory = "rls" | "migration_drift" | "edge_function" | "contract_drift" | "strict_ts";

export type VibecodingFix =
    | {
        type: "create_rls_migration";
        targetFile: string;
        schema: string;
        table: string;
        sql: string;
    }
    | {
        type: "add_function_env_placeholder";
        targetFile: string;
        missingKeys: string[];
    }
    | {
        type: "add_function_cors_handler";
        targetFile: string;
        functionName: string;
    }
    | {
        type: "promote_migration_candidate";
        targetFile: string;
        sourceFile: string;
        sql: string;
    }
    | {
        type: "fix_env_index_access";
        targetFile: string;
        keys: string[];
    }
    | {
        type: "create_rls_index_migration";
        targetFile: string;
        indexes: Array<{ schema: string; table: string; column: string }>;
        sql: string;
    }
    | {
        type: "sync_policy_rls_migration";
        targetFile: string;
        addedPolicies: string[];
        updatedPolicies: string[];
        removedPolicies: string[];
        sql: string;
    }
    | {
        type: "register_table_ownership";
        targetFile: string;
        tables: string[];
    }
    | {
        type: "regenerate_stale_contracts";
        targetFile: string;
    }
    | {
        type: "sync_contract_snapshot";
        targetFile: string;
        snapshotJson: string;
        breakingChanges: string[];
    }
    | {
        type: "create_job_queue_migration";
        targetFile: string;
        queues: string[];
        sql: string;
    }
    | {
        type: "sync_deploy_manifest";
        targetFile: string;
        manifestJson: string;
        driftReasons: string[];
    };

export interface VibecodingDiagnostic {
    category: VibecodingDiagnosticCategory;
    severity: "error" | "warning";
    code: string;
    message: string;
    file?: string;
    suggestion: string;
    fix?: VibecodingFix;
}

export interface VibecodingRepairPlanItem {
    code: string;
    category: VibecodingDiagnosticCategory;
    type: VibecodingFix["type"];
    targetFile: string;
    fix: VibecodingFix;
    readiness: "preview";
    reason: string;
}

export interface VibecodingAnalysisResult {
    diagnostics: VibecodingDiagnostic[];
    repairs: VibecodingRepairPlanItem[];
}

export interface ApplyVibecodingFixOptions {
    rootDir?: string;
    dryRun?: boolean;
}

export interface AppliedVibecodingFix {
    file: string;
    changed: boolean;
    content: string;
    sourceHash: string;
}

const HOST_PROVIDED_FUNCTION_ENV = new Set([
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPACLOUD_RUNTIME_MODE",
    "SUPACLOUD_PROJECT_REF",
    "X_PROJECT_REF",
    "SUPACLOUD_INTERNAL_SUPABASE_URL",
    "SUPACLOUD_INTERNAL_AUTH_URL",
    "SUPACLOUD_INTERNAL_REST_URL",
    "NODE_ENV",
]);

function migrationTimestamp(): string {
    return new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

function parseDotEnvKeys(content: string): Set<string> {
    const keys = new Set<string>();
    for (const raw of content.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq > 0) {
            keys.add(line.slice(0, eq).trim());
        }
    }
    return keys;
}

function extractCreatedTables(sql: string): Array<{ schema: string; table: string }> {
    const found: Array<{ schema: string; table: string }> = [];
    const pattern = /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:(?:"?([a-zA-Z_][a-zA-Z0-9_]*)"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?)/gi;
    for (const match of sql.matchAll(pattern)) {
        const schema = (match[1] ?? "public").toLowerCase();
        const table = (match[2] ?? "").toLowerCase();
        if (schema === "public" && table) {
            found.push({ schema, table });
        }
    }
    return found;
}

function hasRlsEnabled(combinedSql: string, table: string): boolean {
    const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`alter\\s+table\\s+(?:only\\s+)?(?:"?public"?\\.)?"?${escaped}"?\\s+enable\\s+row\\s+level\\s+security`, "i");
    return regex.test(combinedSql);
}

function hasRlsPolicy(combinedSql: string, table: string): boolean {
    const escaped = table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`create\\s+policy\\s+.+?\\s+on\\s+(?:"?public"?\\.)?"?${escaped}"?(?:\\s|;)`, "is");
    return regex.test(combinedSql);
}

async function inspectMigrationsAndRls(root: string, diagnostics: VibecodingDiagnostic[]): Promise<{
    hasMigrations: boolean;
    latestMigrationMtimeMs: number;
}> {
    const migrationsDir = join(root, "supabase", "migrations");
    if (!existsSync(migrationsDir)) {
        return { hasMigrations: false, latestMigrationMtimeMs: 0 };
    }
    const entries = (await readdir(migrationsDir))
        .filter((name) => name.endsWith(".sql"))
        .sort();
    if (entries.length === 0) {
        return { hasMigrations: false, latestMigrationMtimeMs: 0 };
    }

    let latestMtimeMs = 0;
    const seenVersions = new Map<string, string>();
    const sqlTexts: Array<{ file: string; sql: string }> = [];

    for (const entry of entries) {
        const fullPath = join(migrationsDir, entry);
        const info = await stat(fullPath);
        if (info.mtimeMs > latestMtimeMs) latestMtimeMs = info.mtimeMs;

        const versionMatch = entry.match(/^(\d+)_(.+)\.sql$/);
        if (!versionMatch) {
            diagnostics.push({
                category: "migration_drift",
                severity: "warning",
                code: "VIBECODING_MIGRATION_FILENAME",
                message: `Migration "${entry}" does not follow <timestamp>_<name>.sql naming`,
                file: `supabase/migrations/${entry}`,
                suggestion: "Rename or regenerate with `supacloud supabase migration_new --name <change>`.",
            });
        } else {
            const version = versionMatch[1]!;
            const existing = seenVersions.get(version);
            if (existing) {
                diagnostics.push({
                    category: "migration_drift",
                    severity: "error",
                    code: "VIBECODING_MIGRATION_DUPLICATE_VERSION",
                    message: `Duplicate migration version prefix ${version} (${existing} and ${entry})`,
                    file: `supabase/migrations/${entry}`,
                    suggestion: "Use a unique forward timestamp prefix so migrations apply deterministically.",
                });
            } else {
                seenVersions.set(version, entry);
            }
        }

        const sql = await readFile(fullPath, "utf8");
        sqlTexts.push({ file: `supabase/migrations/${entry}`, sql });
    }

    const combinedSql = sqlTexts.map((item) => item.sql).join("\n");
    const createdTables = new Map<string, string>();
    for (const item of sqlTexts) {
        for (const { table } of extractCreatedTables(item.sql)) {
            if (!createdTables.has(table)) createdTables.set(table, item.file);
        }
    }

    const baseStamp = BigInt(migrationTimestamp());
    let stampOffset = 0n;
    const nextStamp = (): string => {
        const value = (baseStamp + stampOffset).toString().padStart(14, "0");
        stampOffset += 1n;
        return value;
    };
    for (const [table, originFile] of createdTables.entries()) {
        const rlsOn = hasRlsEnabled(combinedSql, table);
        const policyOn = hasRlsPolicy(combinedSql, table);
        if (!rlsOn || !policyOn) {
            const targetFile = `supabase/migrations/${nextStamp()}_enable_rls_${table}.sql`;
            const sqlLines: string[] = [];
            if (!rlsOn) {
                sqlLines.push(`alter table public.${table} enable row level security;`);
            }
            if (!policyOn) {
                sqlLines.push(
                    `create policy "${table}_authenticated_read" on public.${table}`,
                    `  for select to authenticated`,
                    `  using (true);`,
                );
            }
            const sql = `${sqlLines.join("\n")}\n`;
            diagnostics.push({
                category: "rls",
                severity: "error",
                code: "VIBECODING_RLS_MISSING_OR_EMPTY",
                message: !rlsOn
                    ? `Table public.${table} does not have Row Level Security enabled in migrations`
                    : `Table public.${table} has RLS enabled without any CREATE POLICY (anon/authenticated reads will return empty [])`,
                file: originFile,
                suggestion: "Add a forward RLS migration and verify multi-user access with `supacloud lite auth_dev_tokens --format json` or `@supacloud/testing` RLS Matrix.",
                fix: {
                    type: "create_rls_migration",
                    targetFile,
                    schema: "public",
                    table,
                    sql,
                },
            });
        }
    }

    const modulesFile = join(root, "supabase", "db", "modules.ts");
    if (existsSync(modulesFile)) {
        const modulesContent = await readFile(modulesFile, "utf8");
        const undeclared = [...createdTables.keys()].filter(
            (table) => !new RegExp(`['"](?:public\\.)?${table}['"]`).test(modulesContent),
        );
        if (undeclared.length > 0) {
            diagnostics.push({
                category: "migration_drift",
                severity: "warning",
                code: "VIBECODING_MODULE_MANIFEST_DRIFT",
                message: `Table(s) ${undeclared.join(", ")} created in migrations are not listed in supabase/db/modules.ts`,
                file: "supabase/db/modules.ts",
                suggestion: "Register owned tables in supabase/db/modules.ts so `supacloud lite complete` reconciles their RLS status.",
                fix: {
                    type: "register_table_ownership",
                    targetFile: "supabase/db/modules.ts",
                    tables: undeclared.map((t) => `public.${t}`),
                },
            });
        }
    }

    const zmodelFile = join(root, "zenstack", "schema.zmodel");
    if (existsSync(zmodelFile)) {
        try {
            const zmodelText = await readFile(zmodelFile, "utf8");
            const customPoliciesSql: Record<string, string> = {};
            const policiesDir = join(root, "db", "policies");
            if (existsSync(policiesDir)) {
                const pEntries = (await readdir(policiesDir)).filter((n) => n.endsWith(".sql")).sort();
                for (const pName of pEntries) {
                    const base = pName.slice(0, -4);
                    const key = base.includes(".") ? base : `public.${base}`;
                    customPoliciesSql[key] = await readFile(join(policiesDir, pName), "utf8");
                }
            }
            const projected = emitPolicyRls(zmodelText, {
                roles: ["anon", "authenticated"],
                ...(Object.keys(customPoliciesSql).length > 0 ? { customPoliciesSql } : {}),
            });
            const existingTableSet = new Set([...createdTables.keys()].map((t) => `public.${t}`));

            // 1) SC4101 missing RLS scan column index autofix on already-migrated tables
            const existingTablePolicies = projected.policies.filter((p) => existingTableSet.has(`${p.schema}.${p.table}`));
            if (existingTablePolicies.length > 0) {
                const indexDiags = lintRlsIndexes({
                    file: "zenstack/schema.zmodel",
                    zmodelText,
                    policies: existingTablePolicies,
                    indexSql: combinedSql,
                    policySql: combinedSql,
                });
                const missingIndexes: Array<{ schema: string; table: string; column: string }> = [];
                const seenIdx = new Set<string>();
                for (const d of indexDiags) {
                    const evSource = d.evidence?.[0]?.source;
                    let schema: string | undefined;
                    let table: string | undefined;
                    let column: string | undefined;
                    if (evSource && evSource.split(".").length === 3) {
                        const parts = evSource.split(".");
                        schema = parts[0];
                        table = parts[1];
                        column = parts[2];
                    } else {
                        const msgMatch = /\bon\s+([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\s+filters by "([^"]+)"/.exec(d.message);
                        schema = msgMatch?.[1] ?? "public";
                        table = msgMatch?.[2];
                        column = msgMatch?.[3];
                    }
                    if (!schema || !table || !column) continue;
                    const key = `${schema}.${table}.${column}`;
                    if (seenIdx.has(key)) continue;
                    seenIdx.add(key);
                    missingIndexes.push({ schema, table, column });
                }
                if (missingIndexes.length > 0) {
                    const idxSql = `${missingIndexes
                        .map((item) => `CREATE INDEX IF NOT EXISTS "idx_${item.table}_${item.column}_rls" ON "${item.schema}"."${item.table}" ("${item.column}");`)
                        .join("\n")}\n`;
                    diagnostics.push({
                        category: "rls",
                        severity: "warning",
                        code: "VIBECODING_RLS_INDEX_MISSING",
                        message: `RLS USING predicate column(s) lack supporting index: ${missingIndexes.map((i) => `${i.schema}.${i.table}.${i.column}`).join(", ")}`,
                        file: "zenstack/schema.zmodel",
                        suggestion: "Add supporting B-tree indexes on RLS scan columns to prevent sequential scan bottlenecks (SC4101).",
                        fix: {
                            type: "create_rls_index_migration",
                            targetFile: `supabase/migrations/${nextStamp()}_add_rls_indexes.sql`,
                            indexes: missingIndexes,
                            sql: idxSql,
                        },
                    });
                }
            }

            // 2) ZModel -> migration RLS policy AST divergence autofix
            const catalog = await compileDataCatalog({
                source: zmodelText,
                schemaPath: "zenstack/schema.zmodel",
                restExecution: "postrust",
            });
            const activeTables = catalog.models.filter((m) => !m.ignored).map((m) => `${m.schema || "public"}.${m.table}`);
            const allTablesMigrated = activeTables.length > 0 && activeTables.every((t) => existingTableSet.has(t));
            if (allTablesMigrated) {
                const includeAnon = projected.policies.some((p) => p.role === "anon");
                const grants = await emitCatalogGrants(zmodelText, {
                    role: "authenticated",
                    ...(includeAnon ? { includeAnon: true } : {}),
                    forceRls: true,
                    ...(Object.keys(customPoliciesSql).length > 0 ? { customPoliciesSql } : {}),
                });
                const rlsAstDiff = await diffPolicyRlsMigrationsAst(
                    grants,
                    sqlTexts.map((x) => x.sql),
                    { managedTables: new Set(activeTables) },
                );
                if (rlsAstDiff.hasChanges && (rlsAstDiff.addedPolicies.length > 0 || rlsAstDiff.updatedPolicies.length > 0 || rlsAstDiff.removedPolicies.length > 0)) {
                    diagnostics.push({
                        category: "rls",
                        severity: "warning",
                        code: "VIBECODING_ZMODEL_RLS_DRIFT",
                        message: `ZModel RLS policies diverged from supabase/migrations/ (added: ${rlsAstDiff.addedPolicies.length}, updated: ${rlsAstDiff.updatedPolicies.length}, removed: ${rlsAstDiff.removedPolicies.length})`,
                        file: "zenstack/schema.zmodel",
                        suggestion: "Apply forward RLS delta migration via `supacloud app schema-diff --write` or `supacloud app fix --write`.",
                        fix: {
                            type: "sync_policy_rls_migration",
                            targetFile: `supabase/migrations/${nextStamp()}_sync_rls_policies.sql`,
                            addedPolicies: [...rlsAstDiff.addedPolicies],
                            updatedPolicies: [...rlsAstDiff.updatedPolicies],
                            removedPolicies: [...rlsAstDiff.removedPolicies],
                            sql: rlsAstDiff.sql,
                        },
                    });
                }
            }
        } catch {
            // ZModel syntax errors are reported by compiler governance checks.
        }
    }

    return { hasMigrations: true, latestMigrationMtimeMs: latestMtimeMs };
}

async function collectTsFilesUnder(
    root: string,
    subdir: string,
): Promise<Array<{ rel: string; abs: string; mtimeMs: number }>> {
    const base = join(root, subdir);
    if (!existsSync(base)) return [];
    const results: Array<{ rel: string; abs: string; mtimeMs: number }> = [];
    const walk = async (dir: string): Promise<void> => {
        const entries = await readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
                await walk(full);
            } else if (entry.isFile() && /\.(?:ts|tsx|mts|cts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
                const info = await stat(full);
                results.push({
                    rel: relative(root, full).replaceAll("\\", "/"),
                    abs: full,
                    mtimeMs: info.mtimeMs,
                });
            }
        }
    };
    await walk(base);
    return results;
}

function findProcessEnvDotKeys(source: string): string[] {
    const keys = new Set<string>();
    for (const rawLine of source.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue;
        const codePart = rawLine.replace(/\/\/.*$/, "");
        for (const match of codePart.matchAll(/\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
            if (match[1]) keys.add(match[1]);
        }
    }
    return [...keys].sort();
}

function rewriteProcessEnvDotAccess(source: string, keys: readonly string[]): string {
    const keySet = new Set(keys);
    return source
        .split("\n")
        .map((line) => {
            const trimmed = line.trim();
            if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
                return line;
            }
            return line.replace(/\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/g, (full, key: string) => (
                keySet.size === 0 || keySet.has(key) ? `process.env[${JSON.stringify(key)}]` : full
            ));
        })
        .join("\n");
}

function extractGeneratedModelFields(modelsSchemaSource: string): Map<string, Set<string>> {
    const models = new Map<string, Set<string>>();
    const objectStartRegex = /export\s+const\s+([A-Za-z_][A-Za-z0-9_]*)Schema\s*=\s*Type\.Object\s*\(\s*\{/g;
    for (const match of modelsSchemaSource.matchAll(objectStartRegex)) {
        const modelName = match[1]!;
        const startIdx = match.index + match[0].length;
        const closeIdx = modelsSchemaSource.indexOf("}", startIdx);
        if (closeIdx < 0) continue;
        const body = modelsSchemaSource.slice(startIdx, closeIdx);
        const fields = new Set<string>();
        for (const line of body.split(/\r?\n/)) {
            const fieldMatch = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z_][A-Za-z0-9_]*))\s*:/.exec(line);
            const name = fieldMatch?.[1] ?? fieldMatch?.[2] ?? fieldMatch?.[3];
            if (name) fields.add(name);
        }
        models.set(modelName, fields);
    }
    return models;
}

async function inspectStrictTsAndAppDrift(root: string, diagnostics: VibecodingDiagnostic[]): Promise<void> {
    const srcFiles = await collectTsFilesUnder(root, "src");
    const scriptFiles = await collectTsFilesUnder(root, "scripts");
    const tsFiles = [...srcFiles, ...scriptFiles];

    const modelsSchemaPath = join(root, "generated", "models.schema.ts");
    const modelFields = existsSync(modelsSchemaPath)
        ? extractGeneratedModelFields(await readFile(modelsSchemaPath, "utf8"))
        : new Map<string, Set<string>>();

    let maxNonTestSrcMtimeMs = 0;

    for (const file of tsFiles) {
        const content = await readFile(file.abs, "utf8");
        if (file.rel.startsWith("src/") && !/\.(?:test|spec)\./.test(file.rel) && file.mtimeMs > maxNonTestSrcMtimeMs) {
            maxNonTestSrcMtimeMs = file.mtimeMs;
        }

        // 1. noPropertyAccessFromIndexSignature: process.env.X -> process.env["X"]
        const dotKeys = findProcessEnvDotKeys(content);
        if (dotKeys.length > 0) {
            diagnostics.push({
                category: "strict_ts",
                severity: "warning",
                code: "VIBECODING_ENV_INDEX_ACCESS",
                message: `Strict TS requires bracket notation for process.env (${dotKeys.map((k) => `process.env.${k}`).join(", ")}) in ${file.rel}`,
                file: file.rel,
                suggestion: "Use bracket notation (`process.env[\"KEY\"]`) or generated typed `env` (`generated/env.ts`).",
                fix: {
                    type: "fix_env_index_access",
                    targetFile: file.rel,
                    keys: dotKeys,
                },
            });
        }

        // 2. Contract Type.Pick(<Model>Schema, [...]) field drift
        if (file.rel.endsWith(".contracts.ts") && modelFields.size > 0) {
            const pickRegex = /Type\.Pick\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)Schema\s*,\s*\[([^\]]*)\]/gs;
            for (const match of content.matchAll(pickRegex)) {
                const modelName = match[1]!;
                const validFields = modelFields.get(modelName);
                if (!validFields) continue;
                const picked = [...match[2]!.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]!);
                const missing = picked.filter((f) => !validFields.has(f));
                if (missing.length > 0) {
                    diagnostics.push({
                        category: "contract_drift",
                        severity: "warning",
                        code: "VIBECODING_CONTRACT_FIELD_DRIFT",
                        message: `${file.rel} Type.Pick(${modelName}Schema, ...) references unknown field(s): ${missing.join(", ")}`,
                        file: file.rel,
                        suggestion: "Re-run `supacloud app compile` or update the Type.Pick field list to match generated/models.schema.ts.",
                    });
                }
            }
        }

        // 3. Mutation command route missing invalidateTags when controller reads use cacheTags
        if (content.includes("@Controller(") && /@Get\s*\([^()]*\bcacheTags\s*:/s.test(content)) {
            const mutationRegex = /@(?:Post|Put|Patch|Delete)\s*\(([^()]*)\)/gs;
            for (const match of content.matchAll(mutationRegex)) {
                const opts = match[1] ?? "";
                if (/\bcommand\s*:/.test(opts) && !/\binvalidateTags\s*:/.test(opts)) {
                    diagnostics.push({
                        category: "contract_drift",
                        severity: "warning",
                        code: "VIBECODING_MUTATION_MISSING_INVALIDATE_TAGS",
                        message: `${file.rel} has a mutation route with \`command:\` but omits \`invalidateTags\`, while @Get routes use \`cacheTags\``,
                        file: file.rel,
                        suggestion: "Add `invalidateTags` matching the query's `cacheTags` so `@supacloud/query` mutations invalidate stale views automatically.",
                    });
                    break;
                }
            }
        }
    }

    // 4. Stale generated/application.ts or generated/slices.ts relative to src/**
    if (maxNonTestSrcMtimeMs > 0) {
        const hasCompilerConfig = existsSync(join(root, "supacloud.config.ts"));
        for (const rel of ["generated/application.ts", "generated/slices.ts"]) {
            const abs = join(root, rel);
            if (!existsSync(abs)) continue;
            const info = await stat(abs);
            if (info.mtimeMs + 1_000 < maxNonTestSrcMtimeMs) {
                diagnostics.push({
                    category: "contract_drift",
                    severity: "warning",
                    code: "VIBECODING_GENERATED_STALE",
                    message: `Generated artifact (${rel}) is older than source files under src/`,
                    file: rel,
                    suggestion: "Recompile with `supacloud app compile` before running check or dev.",
                    ...(hasCompilerConfig
                        ? {
                              fix: {
                                  type: "regenerate_stale_contracts",
                                  targetFile: rel,
                              },
                          }
                        : {}),
                });
            }
        }
    }
}

async function inspectEdgeFunctions(root: string, diagnostics: VibecodingDiagnostic[]): Promise<void> {
    const functionsRoot = join(root, "supabase", "functions");
    if (!existsSync(functionsRoot)) return;

    const envFile = join(functionsRoot, ".env");
    const definedEnvKeys = existsSync(envFile)
        ? parseDotEnvKeys(await readFile(envFile, "utf8"))
        : new Set<string>();

    const entries = await readdir(functionsRoot, { withFileTypes: true });
    const allMissingEnvKeys = new Set<string>();

    for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
        const dir = join(functionsRoot, entry.name);
        const indexName = ["index.ts", "index.tsx", "index.js", "index.mjs"].find((name) => existsSync(join(dir, name)));
        if (!indexName) {
            diagnostics.push({
                category: "edge_function",
                severity: "error",
                code: "VIBECODING_EDGE_FUNCTION_ENTRYPOINT",
                message: `Edge Function "${entry.name}" is missing an index.{ts,tsx,js,mjs} entrypoint`,
                file: `supabase/functions/${entry.name}`,
                suggestion: "Add an index.ts exporting a default Request handler.",
            });
            continue;
        }
        const relFile = `supabase/functions/${entry.name}/${indexName}`;
        const source = await readFile(join(dir, indexName), "utf8");

        if (!/\bexport\s+default\b/.test(source)) {
            diagnostics.push({
                category: "edge_function",
                severity: "error",
                code: "VIBECODING_EDGE_FUNCTION_NO_DEFAULT_EXPORT",
                message: `Edge Function "${entry.name}" must have an \`export default\` handler`,
                file: relFile,
                suggestion: "Export a default `(req: Request) => Response | Promise<Response>` or Elysia/Hono router.",
            });
        }

        const hasCors = /access-control-allow-origin/i.test(source) || /\bOPTIONS\b/.test(source);
        if (!hasCors && /\bexport\s+default\s+(?:async\s+)?function\b/.test(source)) {
            diagnostics.push({
                category: "edge_function",
                severity: "warning",
                code: "VIBECODING_EDGE_FUNCTION_CORS",
                message: `Edge Function "${entry.name}" does not handle CORS preflight (OPTIONS / Access-Control-Allow-Origin)`,
                file: relFile,
                suggestion: "Handle OPTIONS preflight and attach Access-Control-Allow-Origin headers for browser callers.",
                fix: {
                    type: "add_function_cors_handler",
                    targetFile: relFile,
                    functionName: entry.name,
                },
            });
        }

        const envRefs = [
            ...source.matchAll(/(?:Deno\.env\.get\(\s*['"]([A-Z0-9_]+)['"]\s*\)|process\.env(?:\[['"]([A-Z0-9_]+)['"]\]|\.([A-Z0-9_]+))|ctx\.env\.([A-Z0-9_]+))/g),
        ]
            .map((m) => m[1] || m[2] || m[3] || m[4])
            .filter((key): key is string => Boolean(key));
        for (const key of envRefs) {
            if (!HOST_PROVIDED_FUNCTION_ENV.has(key) && !definedEnvKeys.has(key) && !process.env[key]) {
                allMissingEnvKeys.add(key);
            }
        }
    }

    if (allMissingEnvKeys.size > 0) {
        const missingKeys = [...allMissingEnvKeys].sort();
        diagnostics.push({
            category: "edge_function",
            severity: "warning",
            code: "VIBECODING_EDGE_FUNCTION_ENV_MISSING",
            message: `Edge Functions reference env var(s) missing from supabase/functions/.env: ${missingKeys.join(", ")}`,
            file: "supabase/functions/.env",
            suggestion: "Populate these keys in supabase/functions/.env (or preview-generate supabase/functions/.env.example).",
            fix: {
                type: "add_function_env_placeholder",
                targetFile: "supabase/functions/.env.example",
                missingKeys,
            },
        });
    }
}

async function inspectZModelDrift(
    root: string,
    diagnostics: VibecodingDiagnostic[],
): Promise<void> {
    const zmodelPath = join(root, "zenstack", "schema.zmodel");
    if (!existsSync(zmodelPath)) return;
    const zmodelMtimeMs = (await stat(zmodelPath)).mtimeMs;
    const targets = [
        "generated/models.schema.ts",
        "generated/tx.ts",
        ".supacloud/generated/models.schema.ts",
        ".supacloud-lite/generated/models.schema.ts",
    ];
    for (const rel of targets) {
        const abs = join(root, rel);
        if (!existsSync(abs)) continue;
        const info = await stat(abs);
        if (info.mtimeMs + 1_000 < zmodelMtimeMs) {
            diagnostics.push({
                category: "contract_drift",
                severity: "warning",
                code: "VIBECODING_ZMODEL_DRIFT",
                message: `Generated model artifact (${rel}) is older than zenstack/schema.zmodel`,
                file: rel,
                suggestion: "Regenerate ZModel artifacts with `supacloud app compile` or run `supacloud dev`.",
            });
        }
    }
}

async function inspectMigrationCandidates(
    root: string,
    diagnostics: VibecodingDiagnostic[],
): Promise<void> {
    const candidatesDir = join(root, "db", "migration-candidates");
    if (!existsSync(candidatesDir)) return;
    const candidates = (await readdir(candidatesDir)).filter((name) => name.endsWith(".sql")).sort();
    if (candidates.length === 0) return;

    const migrationsDir = join(root, "supabase", "migrations");
    const migrations = existsSync(migrationsDir)
        ? (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql"))
        : [];

    const stamp = migrationTimestamp();
    for (let idx = 0; idx < candidates.length; idx += 1) {
        const entry = candidates[idx]!;
        const promoted = migrations.some((m) => m === entry || m.endsWith(`_${entry}`));
        if (promoted) continue;
        const stem = entry.replace(/\.sql$/, "").replace(/[^A-Za-z0-9_]+/g, "_");
        const candidateSql = await readFile(join(candidatesDir, entry), "utf8");
        const targetFile = `supabase/migrations/${stamp}${idx === 0 ? "" : `_${idx}`}_${stem}.sql`;
        diagnostics.push({
            category: "migration_drift",
            severity: "warning",
            code: "VIBECODING_MIGRATION_CANDIDATE_PENDING",
            message: `Migration candidate "db/migration-candidates/${entry}" has not been reviewed into supabase/migrations/`,
            file: `db/migration-candidates/${entry}`,
            suggestion: `Review the candidate SQL and promote it into ${targetFile} (preview with \`supacloud app fix\`).`,
            fix: {
                type: "promote_migration_candidate",
                targetFile,
                sourceFile: `db/migration-candidates/${entry}`,
                sql: candidateSql,
            },
        });
    }
}

async function inspectContractDrift(
    root: string,
    hasMigrations: boolean,
    latestMigrationMtimeMs: number,
    diagnostics: VibecodingDiagnostic[],
): Promise<void> {
    await inspectZModelDrift(root, diagnostics);
    if (!hasMigrations || latestMigrationMtimeMs === 0) return;
    const candidates = [
        "src/database.types.ts",
        "supabase/database.types.ts",
        ".supacloud/generated/database.types.ts",
        ".supacloud-lite/generated/database.types.ts",
    ];
    for (const rel of candidates) {
        const abs = join(root, rel);
        if (!existsSync(abs)) continue;
        const info = await stat(abs);
        if (info.mtimeMs + 1_000 < latestMigrationMtimeMs) {
            diagnostics.push({
                category: "contract_drift",
                severity: "warning",
                code: "VIBECODING_CONTRACT_DRIFT",
                message: `Generated database types (${rel}) are older than the latest migration in supabase/migrations/`,
                file: rel,
                suggestion: `Regenerate types with \`supacloud lite gen_types --output ${rel}\` or run \`supacloud dev\` to sync automatically.`,
            });
        }
    }
}

async function inspectContractSnapshotAndJobs(
    root: string,
    hasMigrations: boolean,
    diagnostics: VibecodingDiagnostic[],
): Promise<void> {
    // 1. Breaking schema / contract diff lock (.supacloud/contract-snapshot.json)
    const zmodelPath = join(root, "zenstack", "schema.zmodel");
    const snapshotPath = join(root, ".supacloud", "contract-snapshot.json");
    if (existsSync(zmodelPath) && existsSync(snapshotPath)) {
        try {
            const [zmodelSource, rawSnapshot] = await Promise.all([
                readFile(zmodelPath, "utf8"),
                readFile(snapshotPath, "utf8"),
            ]);
            const baseline = parseDataCatalogDocument(JSON.parse(rawSnapshot));
            const current = await compileDataCatalog({
                source: zmodelSource,
                schemaPath: "zenstack/schema.zmodel",
                restExecution: "postrust",
            });
            const breaking = diffDataCatalogSchema(baseline, current).filter((c) => c.kind === "breaking");
            if (breaking.length > 0) {
                const summary = breaking.map((c) => `${c.code} (${c.path})`).join(", ");
                diagnostics.push({
                    category: "contract_drift",
                    severity: "warning",
                    code: "VIBECODING_BREAKING_SCHEMA_CHANGE",
                    message: `Breaking ZModel schema change(s) detected against .supacloud/contract-snapshot.json: ${summary}`,
                    file: "zenstack/schema.zmodel",
                    suggestion: "Verify backward compatibility (expand-migrate-contract) before updating .supacloud/contract-snapshot.json via `supacloud app compile` or `supacloud app fix --write`.",
                    fix: {
                        type: "sync_contract_snapshot",
                        targetFile: ".supacloud/contract-snapshot.json",
                        snapshotJson: `${JSON.stringify(current, null, 2)}\n`,
                        breakingChanges: breaking.map((c) => `${c.code}:${c.path}`),
                    },
                });
            }
        } catch {
            // Malformed snapshot or ZModel syntax errors are surfaced by compiler diagnostics.
        }
    }

    // 2. @Job decorator -> pgmq queue SQL migration check
    const srcDir = join(root, "src");
    if (hasMigrations && existsSync(srcDir)) {
        const srcFiles = await collectTsFilesUnder(root, "src");
        let hasJobDecorator = false;
        const fallbackQueueNames = new Set<string>();
        const sanitizeQueue = (raw: string): string =>
            raw.trim().replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase().slice(0, 47) || "default_jobs";
        for (const f of srcFiles) {
            const txt = await readFile(f.abs, "utf8");
            if (txt.includes("@Job(")) {
                hasJobDecorator = true;
                for (const m of txt.matchAll(/@Job\s*\(\s*(?:\{[^}]*?\bname\s*:\s*["']([^"']+)["']|["']([^"']+)["'])/gs)) {
                    const jobName = m[1] ?? m[2];
                    if (jobName) fallbackQueueNames.add(sanitizeQueue(jobName));
                }
            }
        }
        if (hasJobDecorator) {
            try {
                const candidateQueueNames = new Set<string>(fallbackQueueNames);
                if (existsSync(join(srcDir, "app.module.ts"))) {
                    try {
                        const graph = await analyzeProject(srcDir);
                        const jobInfra = generateJobInfrastructureFromGraph(graph);
                        for (const q of jobInfra.queues) {
                            candidateQueueNames.add(q.queueName);
                        }
                    } catch {
                        // Fall back to direct decorator extraction when app.module.ts is incomplete.
                    }
                }
                const queueList = [...candidateQueueNames].sort();
                if (queueList.length > 0) {
                    const migrationsDir = join(root, "supabase", "migrations");
                    let combinedMigSql = "";
                    if (existsSync(migrationsDir)) {
                        const sqlNames = (await readdir(migrationsDir)).filter((n) => n.endsWith(".sql")).sort();
                        const parts = await Promise.all(sqlNames.map((n) => readFile(join(migrationsDir, n), "utf8")));
                        combinedMigSql = parts.join("\n");
                    }
                    const missingQueues: string[] = [];
                    for (const queueName of queueList) {
                        const escaped = queueName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                        const declaredRe = new RegExp(`pgmq\\.create\\s*\\(\\s*'${escaped}'\\s*\\)`, "i");
                        if (!declaredRe.test(combinedMigSql)) {
                            missingQueues.push(queueName);
                        }
                    }
                    if (missingQueues.length > 0) {
                        const sqlBlocks = missingQueues.map((qName) => [
                            `DO $supacloud_pgmq$`,
                            `BEGIN`,
                            `  IF EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'pgmq') THEN`,
                            `    IF NOT EXISTS (SELECT 1 FROM pgmq.list_queues() WHERE queue_name = '${qName}') THEN`,
                            `      PERFORM pgmq.create('${qName}');`,
                            `    END IF;`,
                            `  END IF;`,
                            `END $supacloud_pgmq$;`,
                        ].join("\n"));
                        const queueSql = `CREATE EXTENSION IF NOT EXISTS "pgmq";\n${sqlBlocks.join("\n")}\n`;
                        diagnostics.push({
                            category: "migration_drift",
                            severity: "warning",
                            code: "VIBECODING_JOB_QUEUE_UNDECLARED",
                            message: `@Job queue(s) ${missingQueues.join(", ")} are not initialized via pgmq.create(...) in supabase/migrations/`,
                            file: "src",
                            suggestion: "Create an idempotent pgmq queue initialization migration via `supacloud app fix --write`.",
                            fix: {
                                type: "create_job_queue_migration",
                                targetFile: `supabase/migrations/${migrationTimestamp()}_init_pgmq_job_queues.sql`,
                                queues: missingQueues,
                                sql: queueSql,
                            },
                        });
                    }
                }
            } catch {
                // Graph parse issues are reported by compiler check.
            }
        }
    }

    // 3. @Schedule / @Job / envSchema -> supacloud.json deploy manifest convergence check
    const manifestFile = join(root, "supacloud.json");
    if (existsSync(manifestFile) && existsSync(srcDir)) {
        try {
            const srcFiles = await collectTsFilesUnder(root, "src");
            let hasScheduleMarker = false;
            for (const f of srcFiles) {
                const txt = await readFile(f.abs, "utf8");
                if (txt.includes("@Schedule(") || /schedule\s*:\s*\{/.test(txt)) {
                    hasScheduleMarker = true;
                    break;
                }
            }
            const loadedConfig = await loadSupacloudConfig(root);
            if (hasScheduleMarker || loadedConfig.envSchema) {
                const defaults = resolveSupacloudConfig(loadedConfig, root);
                const graphRoot = loadedConfig.root ? resolve(root, loadedConfig.root) : defaults.rootDir;
                const graph = await analyzeProject(existsSync(graphRoot) ? graphRoot : srcDir);
                const projected = projectSupacloudDeployManifestFromGraph(graph, {
                    ...(loadedConfig.envSchema ? { envSchema: loadedConfig.envSchema } : {}),
                });
                const rawText = (await readFile(manifestFile, "utf8")).replace(/^\s*\/\/.*$/gm, "");
                const existingRaw = JSON.parse(rawText) as Record<string, unknown>;
                const merged = mergeDeployManifestIntoSupacloudJson(existingRaw, projected);
                if (merged.changed && merged.driftReasons.length > 0) {
                    diagnostics.push({
                        category: "contract_drift",
                        severity: "warning",
                        code: "VIBECODING_DEPLOY_MANIFEST_DRIFT",
                        message: `supacloud.json is out of sync with @Schedule / envSchema declarations (${merged.driftReasons.join(", ")})`,
                        file: "supacloud.json",
                        suggestion: "Sync @Schedule crons, scheduled Edge Functions, and required secret_names into supacloud.json via `supacloud app sync-manifest --write` or `supacloud app fix --write`.",
                        fix: {
                            type: "sync_deploy_manifest",
                            targetFile: "supacloud.json",
                            manifestJson: `${JSON.stringify(merged.nextConfig, null, 2)}\n`,
                            driftReasons: [...merged.driftReasons],
                        },
                    });
                }
            }
        } catch {
            // Malformed supacloud.json or incomplete TS graph is reported by config/compiler checks.
        }
    }
}

export async function analyzeVibecodingProject(rootDir: string): Promise<VibecodingAnalysisResult> {
    const root = resolve(rootDir);
    const diagnostics: VibecodingDiagnostic[] = [];
    const { hasMigrations, latestMigrationMtimeMs } = await inspectMigrationsAndRls(root, diagnostics);
    await inspectMigrationCandidates(root, diagnostics);
    await inspectEdgeFunctions(root, diagnostics);
    await inspectContractDrift(root, hasMigrations, latestMigrationMtimeMs, diagnostics);
    await inspectStrictTsAndAppDrift(root, diagnostics);
    await inspectContractSnapshotAndJobs(root, hasMigrations, diagnostics);

    const repairs: VibecodingRepairPlanItem[] = diagnostics.flatMap((diag): VibecodingRepairPlanItem[] => {
        if (!diag.fix) return [];
        return [{
            code: diag.code,
            category: diag.category,
            type: diag.fix.type,
            targetFile: diag.fix.targetFile,
            fix: diag.fix,
            readiness: "preview",
            reason: diag.suggestion,
        }];
    });

    return { diagnostics, repairs };
}

export function isVibecodingFix(value: unknown): value is VibecodingFix {
    if (!value || typeof value !== "object") return false;
    const type = (value as { type?: unknown }).type;
    return type === "create_rls_migration"
        || type === "add_function_env_placeholder"
        || type === "add_function_cors_handler"
        || type === "promote_migration_candidate"
        || type === "fix_env_index_access"
        || type === "create_rls_index_migration"
        || type === "sync_policy_rls_migration"
        || type === "register_table_ownership"
        || type === "regenerate_stale_contracts"
        || type === "sync_contract_snapshot"
        || type === "create_job_queue_migration"
        || type === "sync_deploy_manifest";
}

async function resolveSafeTargetFile(rootDir: string, targetFile: string): Promise<{ root: string; file: string }> {
    const root = await realpath(rootDir);
    if (isAbsolute(targetFile)) {
        throw new Error("Fix targetFile must be relative to rootDir");
    }
    const file = resolve(root, targetFile);
    const rel = relative(root, file);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error("Fix target must stay inside rootDir");
    }
    if (existsSync(file)) {
        const st = await lstat(file);
        const resolved = await realpath(file);
        const resolvedRel = relative(root, resolved);
        if (st.isSymbolicLink() || !st.isFile() || isAbsolute(resolvedRel) || resolvedRel === ".." || resolvedRel.startsWith(`..${sep}`)) {
            throw new Error("Fix target must be a regular file inside rootDir");
        }
    }
    return { root, file };
}

export async function applyVibecodingFix(
    fix: VibecodingFix,
    options: ApplyVibecodingFixOptions = {},
): Promise<AppliedVibecodingFix> {
    const resolvedRoot = options.rootDir ?? process.cwd();
    const { root, file } = await resolveSafeTargetFile(resolvedRoot, fix.targetFile);
    const original = existsSync(file) ? await readFile(file, "utf8") : "";
    const sourceHash = createHash("sha256").update(original).digest("hex");
    let content: string;

    switch (fix.type) {
        case "create_rls_migration":
        case "promote_migration_candidate":
        case "create_rls_index_migration":
        case "sync_policy_rls_migration":
        case "create_job_queue_migration": {
            content = fix.sql;
            break;
        }
        case "sync_contract_snapshot": {
            content = fix.snapshotJson;
            break;
        }
        case "sync_deploy_manifest": {
            content = fix.manifestJson;
            break;
        }
        case "register_table_ownership": {
            if (!existsSync(file)) {
                throw new Error(`Module manifest file not found: ${fix.targetFile}`);
            }
            let updated = original;
            for (const qualified of fix.tables) {
                const dot = qualified.indexOf(".");
                const schema = dot > 0 ? qualified.slice(0, dot) : "public";
                const table = dot > 0 ? qualified.slice(dot + 1) : qualified;
                const patched = syncSliceDbModulesContent(updated, schema, table);
                if (patched !== null) {
                    updated = patched;
                }
            }
            content = updated;
            break;
        }
        case "regenerate_stale_contracts": {
            const loadedConfig = await loadSupacloudConfig(root);
            const defaults = resolveSupacloudConfig(loadedConfig, root);
            const compileOpts = compileOptionsFromConfig({
                ...loadedConfig,
                outDir: defaults.outDir,
            }, root);
            if (options.dryRun === false) {
                await compileProject({ ...compileOpts, writeOnError: false });
                if (existsSync(file)) {
                    const now = new Date();
                    await utimes(file, now, now);
                }
                const refreshed = existsSync(file) ? await readFile(file, "utf8") : original;
                return {
                    file,
                    changed: true,
                    content: refreshed,
                    sourceHash,
                };
            }
            content = `${original}\n// Preview: run with --write to recompile ${fix.targetFile} via @supacloud/compiler\n`;
            break;
        }
        case "add_function_env_placeholder": {
            const existingKeys = parseDotEnvKeys(original);
            const missing = fix.missingKeys.filter((key) => !existingKeys.has(key));
            if (missing.length === 0) {
                content = original;
            } else {
                const suffix = missing.map((key) => `${key}=replace-me`).join("\n") + "\n";
                content = original ? `${original.replace(/\n*$/, "\n")}${suffix}` : suffix;
            }
            break;
        }
        case "add_function_cors_handler": {
            if (!existsSync(file)) {
                throw new Error(`Function file not found: ${fix.targetFile}`);
            }
            if (/access-control-allow-origin/i.test(original)) {
                content = original;
            } else {
                const corsBlock = [
                    "const CORS_HEADERS = {",
                    '  "Access-Control-Allow-Origin": "*",',
                    '  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",',
                    '  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",',
                    "};",
                    "",
                ].join("\n");
                const replaced = original.replace(
                    /(export\s+default\s+(?:async\s+)?function(?:\s+[A-Za-z0-9_$]+)?\s*\(\s*([A-Za-z0-9_$]+)[^)]*\)\s*\{)/,
                    `$1\n  if ($2.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });`,
                );
                if (replaced === original) {
                    throw new Error(`Could not safely inject CORS preflight into ${fix.targetFile}; edit manually`);
                }
                content = `${corsBlock}${replaced}`;
            }
            break;
        }
        case "fix_env_index_access": {
            if (!existsSync(file)) {
                throw new Error(`Target source file not found: ${fix.targetFile}`);
            }
            content = rewriteProcessEnvDotAccess(original, fix.keys);
            break;
        }
    }

    const result: AppliedVibecodingFix = {
        file,
        changed: content !== original,
        content,
        sourceHash,
    };

    if (options.dryRun === false && result.changed) {
        await mkdir(dirname(file), { recursive: true });
        const temp = `${file}.supacloud-fix-${randomUUID()}`;
        try {
            await writeFile(temp, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
            await rename(temp, file);
        } finally {
            await unlink(temp).catch(() => {});
        }
    }

    return result;
}

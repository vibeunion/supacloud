import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import {
    compileDataCatalog,
    emitCatalogGrants,
    generateModelSchemasFromCatalog,
    generateTypedCommandTxFromCatalog,
    type DataCatalogDocument,
} from "@supacloud/compiler";

export const SLICE_OPERATIONS = ["list", "detail", "create", "approve"] as const;
export type SliceOperation = (typeof SLICE_OPERATIONS)[number];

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
}

export interface SliceScaffoldWrite {
    readonly path: string;
    readonly content: string;
    readonly overwrite?: boolean;
}

export interface SliceScaffoldResult {
    readonly slug: string;
    readonly modelName: string;
    readonly modulePath: string;
    readonly moduleSymbol: string;
    readonly files: readonly SliceScaffoldWrite[];
    readonly migrationCandidatePath: string;
    readonly ops: readonly SliceOperation[];
    readonly modelFields: readonly string[];
}

type CatalogModel = DataCatalogDocument["models"][number];
type CatalogField = CatalogModel["fields"][number];

const SYSTEM_CREATE_EXCLUDED = new Set([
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

function pascalCase(value: string): string {
    return value
        .split(/[^A-Za-z0-9]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join("");
}

function camelCase(value: string): string {
    const p = pascalCase(value);
    return p ? p.charAt(0).toLowerCase() + p.slice(1) : "";
}

function upperSnake(value: string): string {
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
        return [...SLICE_OPERATIONS];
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

function safeRelativeInsideRoot(root: string, relPath: string, label: string): { abs: string; rel: string } {
    const normalizedRoot = resolve(root);
    const abs = resolve(normalizedRoot, relPath);
    const rel = relative(normalizedRoot, abs).replaceAll("\\", "/");
    if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("/")) {
        throw new Error(`${label} must stay inside the project root: ${relPath}`);
    }
    return { abs, rel };
}

function sqlTypeForField(field: CatalogField): string {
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

function defaultLiteralForField(field: CatalogField, enumValues: ReadonlyMap<string, readonly string[]>): string {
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
        default:
            return JSON.stringify(`sample-${field.name}`);
    }
}

function buildMigrationCandidateSql(model: CatalogModel, grantsSql: string): string {
    const schema = model.schema || "public";
    const table = model.table;
    const scalarFields = model.fields.filter((f) => !f.ignored && f.kind !== "relation");
    const colLines = scalarFields.map((field) => {
        const baseSql = sqlTypeForField(field);
        const sqlType = field.array ? `${baseSql}[]` : baseSql;
        const nullable = field.optional ? "" : " not null";
        const pk = field.name === "id" ? " primary key" : "";
        return `  "${field.column}" ${sqlType}${nullable}${pk}`;
    });
    const header = [
        `-- REVIEW REQUIRED: verify DDL and RLS policies, then move into supabase/migrations/ before applying.`,
        `-- Derived from ZenStack model ${model.name} (${schema}.${table}).`,
        "",
        `create table if not exists "${schema}"."${table}" (`,
        colLines.join(",\n"),
        `);`,
        "",
        `alter table "${schema}"."${table}" enable row level security;`,
        `alter table "${schema}"."${table}" force row level security;`,
        "",
    ].join("\n");
    const trimmedGrants = grantsSql.trim();
    return trimmedGrants ? `${header}${trimmedGrants}\n` : header;
}

/**
 * Safely registers an RPC capability inside an existing literal
 * `commandCapabilities: { ... rpc: { ... } }` object (or array) in `supacloud.config.ts`.
 * Returns null if the capability is already registered or the config is dynamic.
 */
export function syncSliceRpcCapability(configSource: string, rpc: string): string | null {
    const escaped = rpc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const objPattern = /(commandCapabilities\s*:\s*\{[\s\S]*?\brpc\s*:\s*\{)([\s\S]*?)(\})/;
    const objMatch = objPattern.exec(configSource);
    if (objMatch) {
        const prefix = objMatch[1] ?? "";
        const inside = objMatch[2] ?? "";
        const suffix = objMatch[3] ?? "";
        if (new RegExp(`(?:^|[,{\\s])(?:["']${escaped}["']|${escaped})\\s*:`).test(inside)) {
            return null;
        }
        const entry = `${JSON.stringify(rpc)}: { boundary: "database", transaction: true, idempotency: true, audit: true }`;
        const trimmed = inside.trim();
        const updatedInside = trimmed.length === 0
            ? ` ${entry} `
            : `\n      ${trimmed.replace(/,\s*$/, "")},\n      ${entry},\n    `;
        return configSource.replace(objPattern, `${prefix}${updatedInside}${suffix}`);
    }

    const arrPattern = /(commandCapabilities\s*:\s*\{[\s\S]*?\brpc\s*:\s*\[)([\s\S]*?)(\])/;
    const arrMatch = arrPattern.exec(configSource);
    if (!arrMatch) return null;
    const prefix = arrMatch[1] ?? "";
    const inside = arrMatch[2] ?? "";
    const suffix = arrMatch[3] ?? "";
    if (new RegExp(`["']${escaped}["']`).test(inside)) {
        return null;
    }
    const trimmed = inside.trim();
    const updatedInside = trimmed.length === 0
        ? JSON.stringify(rpc)
        : `${trimmed.replace(/,\s*$/, "")}, ${JSON.stringify(rpc)}`;
    return configSource.replace(arrPattern, `${prefix}${updatedInside}${suffix}`);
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
    const rpcBlock = options.rpc
        ? `commandCapabilities: {\n    requirePersistentAdapters: true,\n    permission: true,\n    audit: true,\n    idempotency: true,\n    transaction: true,\n    rpc: {\n      ${JSON.stringify(options.rpc)}: { boundary: "database", transaction: true, idempotency: true, audit: true },\n    },\n  },`
        : undefined;

    const bareCall = /(defineSupacloudConfig\s*\(\s*(?:\{\s*\})?\s*\))/;
    if (bareCall.test(configSource)) {
        const fields = [
            `  zmodel: ${JSON.stringify(options.zmodelPath)},`,
            `  generateFeatureManifest: true,`,
            ...(rpcBlock ? rpcBlock.split("\n").map((line) => `  ${line}`) : []),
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
    if (options.rpc && !/\bcommandCapabilities\s*:/.test(next) && rpcBlock) {
        insertions.push(...rpcBlock.split("\n").map((line) => `  ${line}`));
    }
    if (insertions.length > 0) {
        next = next.replace(objectConfigHead, `$1\n${insertions.join("\n")}`);
    }

    if (options.rpc && /\bcommandCapabilities\s*:/.test(next)) {
        const updatedRpc = syncSliceRpcCapability(next, options.rpc);
        if (updatedRpc !== null) {
            next = updatedRpc;
        }
    }

    return next === configSource ? null : next;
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
        : [...SLICE_OPERATIONS];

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
    const enumValues = new Map<string, readonly string[]>(
        catalog.enums.map((e) => [e.name, e.values.map((v) => v.value)]),
    );

    const scalarFields = modelDef.fields.filter((f) => !f.ignored && f.kind !== "relation");
    if (scalarFields.length === 0) {
        throw new Error(`Model ${modelName} has no scalar columns to project`);
    }

    const fieldNames = scalarFields.map((f) => f.name);
    const hasField = (name: string) => fieldNames.includes(name);
    const hasId = hasField("id");
    const hasTenantId = hasField("tenantId");
    const hasOwnerId = hasField("ownerId");
    const hasState = hasField("state");
    const hasVersion = hasField("version");
    const idField = hasId ? "id" : fieldNames[0]!;

    const createPickFields = scalarFields
        .filter((f) => !SYSTEM_CREATE_EXCLUDED.has(f.name))
        .map((f) => f.name);
    if (createPickFields.length === 0) {
        createPickFields.push(idField);
    }

    const className = pascalCase(slug);
    const modelCamel = camelCase(modelDef.name);
    const portToken = `${upperSnake(slug)}_PORT`;

    const sliceDirAbs = resolve(root, dir, slug);
    const generatedDirAbs = resolve(root, outDir);
    let genImportBase = relative(sliceDirAbs, generatedDirAbs).replaceAll("\\", "/");
    if (!genImportBase.startsWith(".")) genImportBase = `./${genImportBase}`;

    const hasCreate = ops.includes("create");
    const hasApprove = ops.includes("approve");
    const hasList = ops.includes("list");
    const hasDetail = ops.includes("detail");
    const hasMutations = hasCreate || hasApprove;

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
        `  id: Type.String({ minLength: 1, maxLength: 128 }),`,
        `}, { additionalProperties: false });`,
        `export type ${className}Params = Static<typeof ${className}Params>;`,
    ];

    if (hasList) {
        contractLines.push(
            "",
            `export const ${className}ListResponse = Type.Array(${modelDef.name}Summary);`,
            `export type ${className}ListResponse = Static<typeof ${className}ListResponse>;`,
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
    if (hasApprove) {
        const versionFieldLine = hasVersion ? `\n  expectedVersion: Type.Integer({ minimum: 1 }),` : "";
        contractLines.push(
            "",
            `export const ${modelDef.name}ApproveBody = Type.Object({${versionFieldLine}`,
            `}, { additionalProperties: false });`,
            `export type ${modelDef.name}ApproveBody = Static<typeof ${modelDef.name}ApproveBody>;`,
            "",
            `export const ${modelDef.name}ApproveInput = Type.Object({`,
            `  id: Type.String({ minLength: 1, maxLength: 128 }),${versionFieldLine}`,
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
    if (hasList) portMethods.push(`  list(context: unknown): Promise<${className}ListResponse>;`);
    if (hasDetail) portMethods.push(`  detail(context: unknown, id: string): Promise<${className}DetailResponse>;`);
    if (hasCreate) portMethods.push(`  create(context: unknown, idempotencyKey: string, input: ${modelDef.name}CreateInput): Promise<${modelDef.name}Receipt>;`);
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
    if (hasMutations) {
        const contractImports: string[] = [`${modelDef.name}Decision`];
        if (hasCreate) contractImports.push(`${modelDef.name}CreateInput`);
        if (hasApprove) contractImports.push(`${modelDef.name}ApproveInput`);

        commandLines.push(
            `import { Command, type ModelCommandPrincipal } from "@supacloud/app/core";`,
            `import { ModelCommand, type ModelCommandExecutionContext } from "@supacloud/commands";`,
            `import type { GeneratedCommandTx, GeneratedModelDb } from "${genImportBase}/tx";`,
            `import { ${contractImports.join(", ")} } from "./${slug}.contracts";`,
            "",
        );

        const rpcOption = input.rpc ? `\n  rpc: ${JSON.stringify(input.rpc)},` : "";

        if (hasCreate) {
            commandClassNames.push(`Create${modelDef.name}`);
            const dataFields: string[] = ["...input"];
            if (hasTenantId) dataFields.push("tenantId: ctx.principal.tenantId");
            if (hasOwnerId) dataFields.push("ownerId: ctx.principal.id");
            if (hasState) {
                const stateField = scalarFields.find((f) => f.name === "state");
                const draftLiteral = stateField?.kind === "enum"
                    ? JSON.stringify(enumValues.get(stateField.typeName)?.[0] ?? "draft")
                    : JSON.stringify("draft");
                dataFields.push(`state: ${draftLiteral}`);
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
                `export class Create${modelDef.name} extends ModelCommand<`,
                `  typeof ${modelDef.name}CreateInput,`,
                `  typeof ${modelDef.name}Decision,`,
                `  GeneratedModelDb,`,
                `  ModelCommandPrincipal,`,
                `  GeneratedCommandTx`,
                `> {`,
                `  readonly name = ${JSON.stringify(`${slug}.create`)};`,
                `  readonly input = ${modelDef.name}CreateInput;`,
                `  readonly result = ${modelDef.name}Decision;`,
                `  readonly auditEvent = ${JSON.stringify(`${slug}.create.decided`)};`,
                `  override readonly permission = ${JSON.stringify(permission)};`,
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

        if (hasApprove) {
            commandClassNames.push(`Approve${modelDef.name}`);
            const whereParts: string[] = [];
            if (hasTenantId) whereParts.push("tenantId: ctx.principal.tenantId");
            whereParts.push(`${idField}: input.id`);
            if (hasState) {
                const stateField = scalarFields.find((f) => f.name === "state");
                const draftLiteral = stateField?.kind === "enum"
                    ? JSON.stringify(enumValues.get(stateField.typeName)?.[0] ?? "draft")
                    : JSON.stringify("draft");
                whereParts.push(`state: ${draftLiteral}`);
            }
            if (hasVersion) whereParts.push("version: input.expectedVersion");

            const updateParts: string[] = [];
            if (hasState) {
                const stateField = scalarFields.find((f) => f.name === "state");
                const enumList = stateField?.kind === "enum" ? enumValues.get(stateField.typeName) : undefined;
                const approvedLiteral = enumList
                    ? JSON.stringify(enumList.find((v) => v === "approved") ?? enumList[1] ?? enumList[0] ?? "approved")
                    : JSON.stringify("approved");
                updateParts.push(`state: ${approvedLiteral}`);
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
                `export class Approve${modelDef.name} extends ModelCommand<`,
                `  typeof ${modelDef.name}ApproveInput,`,
                `  typeof ${modelDef.name}Decision,`,
                `  GeneratedModelDb,`,
                `  ModelCommandPrincipal,`,
                `  GeneratedCommandTx`,
                `> {`,
                `  readonly name = ${JSON.stringify(`${slug}.approve`)};`,
                `  readonly input = ${modelDef.name}ApproveInput;`,
                `  readonly result = ${modelDef.name}Decision;`,
                `  readonly auditEvent = ${JSON.stringify(`${slug}.approve.decided`)};`,
                `  override readonly permission = ${JSON.stringify(permission)};`,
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
    const appCoreImports = new Set<string>([
        "Controller",
        "Inject",
        "Injectable",
        "InjectionToken",
        "Module",
        "REQUEST_CONTEXT",
        "STANDARD_GOVERNANCE_ERRORS",
        "mapGovernanceError",
        "type StandardGovernanceError",
    ]);
    if (hasList || hasDetail) appCoreImports.add("Get");
    if (hasDetail || hasApprove) appCoreImports.add("Param");
    if (hasCreate || hasApprove) {
        appCoreImports.add("Post");
        appCoreImports.add("Body");
        appCoreImports.add("Headers");
    }

    const moduleContractImports: string[] = [`type ${className}Port`];
    if (hasList) moduleContractImports.push(`${className}ListResponse`);
    if (hasDetail) moduleContractImports.push(`${className}Params`, `${className}DetailResponse`);
    if (hasApprove && !moduleContractImports.includes(`${className}Params`)) {
        moduleContractImports.push(`${className}Params`);
    }
    if (hasCreate) moduleContractImports.push(`${modelDef.name}CreateInput`);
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
            `    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },`,
            `  })`,
            `  list(): Effect.Effect<${className}ListResponse, StandardGovernanceError, never> {`,
            `    return Effect.tryPromise({ try: () => this.port.list(this.context), catch: mapGovernanceError });`,
            `  }`,
        );
    }
    if (hasDetail) {
        if (routeMethods.length > 0) routeMethods.push("");
        routeMethods.push(
            `  @Get("/:id", {`,
            ...readPermLine,
            `    tags: [${JSON.stringify(`${slug}.detail`)}],`,
            `    params: ${className}Params,`,
            `    responses: { 200: ${className}DetailResponse },`,
            `    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },`,
            `  })`,
            `  detail(@Param("id") id: string): Effect.Effect<${className}DetailResponse, StandardGovernanceError, never> {`,
            `    return Effect.tryPromise({ try: () => this.port.detail(this.context, id), catch: mapGovernanceError });`,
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
            `    tags: [${JSON.stringify(`${slug}.list`)}, ${JSON.stringify(`${slug}.detail`)}],`,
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
    if (hasApprove) {
        if (routeMethods.length > 0) routeMethods.push("");
        const approveArg = hasVersion ? `{ id, expectedVersion: body.expectedVersion }` : `{ id }`;
        routeMethods.push(
            `  @Post("/:id/approve", {`,
            `    permission: ${JSON.stringify(permission)},`,
            `    params: ${className}Params,`,
            `    body: ${modelDef.name}ApproveBody,`,
            `    headers: ${className}KeyHeaders,`,
            `    idempotency: "required",`,
            `    tags: [${JSON.stringify(`${slug}.list`)}, ${JSON.stringify(`${slug}.detail`)}],`,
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

    const moduleLines: string[] = [
        `import { Effect } from "effect";`,
        `import {`,
        `  ${[...appCoreImports].join(", ")},`,
        `} from "@supacloud/app/core";`,
        ...(commandClassNames.length > 0
            ? [`import { ${commandClassNames.join(", ")} } from "./${slug}.commands";`]
            : []),
        `import { ${moduleContractImports.join(", ")} } from "./${slug}.contracts";`,
        "",
        `export const ${portToken} = new InjectionToken<${className}Port>(${JSON.stringify(`${slug}.port`)});`,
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

    // 4. <slug>.test.ts
    const sampleRowEntries = scalarFields.map((field) => {
        if (field.name === idField) return `${JSON.stringify(field.name)}: "item-1"`;
        if (field.name === "tenantId") return `"tenantId": "tenant-1"`;
        if (field.name === "ownerId") return `"ownerId": "user-1"`;
        if (field.name === "state") {
            const draft = field.kind === "enum"
                ? JSON.stringify(enumValues.get(field.typeName)?.[0] ?? "draft")
                : JSON.stringify("draft");
            return `"state": ${draft}`;
        }
        if (field.name === "version") return `"version": 1`;
        return `${JSON.stringify(field.name)}: ${defaultLiteralForField(field, enumValues)}`;
    });

    const sampleCreateInputEntries = createPickFields.map((name) => {
        const field = scalarFields.find((f) => f.name === name)!;
        if (name === idField) return `${JSON.stringify(name)}: "item-1"`;
        return `${JSON.stringify(name)}: ${defaultLiteralForField(field, enumValues)}`;
    });

    const testLines: string[] = [
        `// Swap createMemoryTestStore() for createLiteDevHost() from @supacloud/elysia to run against live Lite PostgreSQL.`,
        `import { describe, expect, test } from "bun:test";`,
        `import { mapGovernanceError, type ModelCommandPrincipal } from "@supacloud/app/core";`,
    ];

    if (hasMutations) {
        testLines.push(
            `import type { CommandStore, OperationReference, StoredCommand } from "@supacloud/contracts";`,
            `import type { GeneratedCommandTx, ${modelDef.name}Row } from "${genImportBase}/tx";`,
            `import { ${commandClassNames.join(", ")} } from "./${slug}.commands";`,
            "",
            `function createMemoryTestStore(initialRows: ${modelDef.name}Row[] = []) {`,
            `  let records = new Map<string, StoredCommand>();`,
            `  let rows = [...initialRows];`,
            `  const refKey = (ref: OperationReference) => JSON.stringify([ref.tenantId, ref.actorId, ref.command, ref.operationId]);`,
            `  const matches = (row: Record<string, unknown>, where?: Record<string, unknown>) =>`,
            `    !where || Object.entries(where).every(([k, v]) => row[k] === v);`,
            `  const delegate = {`,
            `    async findUnique({ where }: { readonly where: Record<string, unknown> }) {`,
            `      return rows.find((r) => matches(r as unknown as Record<string, unknown>, where)) ?? null;`,
            `    },`,
            `    async findUniqueOrThrow({ where }: { readonly where: Record<string, unknown> }) {`,
            `      const found = rows.find((r) => matches(r as unknown as Record<string, unknown>, where));`,
            `      if (!found) throw new Error("Not found");`,
            `      return found;`,
            `    },`,
            `    async findFirst(args?: { readonly where?: Record<string, unknown> }) {`,
            `      return rows.find((r) => matches(r as unknown as Record<string, unknown>, args?.where)) ?? null;`,
            `    },`,
            `    async findMany(args?: { readonly where?: Record<string, unknown> }) {`,
            `      return rows.filter((r) => matches(r as unknown as Record<string, unknown>, args?.where));`,
            `    },`,
            `    async count(args?: { readonly where?: Record<string, unknown> }) {`,
            `      return rows.filter((r) => matches(r as unknown as Record<string, unknown>, args?.where)).length;`,
            `    },`,
            `    async create({ data }: { readonly data: Record<string, unknown> }) {`,
            `      const next = { ${sampleRowEntries.join(", ")}, ...data } as unknown as ${modelDef.name}Row;`,
            `      rows.push(next);`,
            `      return next;`,
            `    },`,
            `    async createMany({ data, skipDuplicates }: { readonly data: readonly Record<string, unknown>[]; readonly skipDuplicates?: boolean }) {`,
            `      let count = 0;`,
            `      for (const entry of data) {`,
            `        const exists = rows.some((r) => (r as unknown as Record<string, unknown>)[${JSON.stringify(idField)}] === entry[${JSON.stringify(idField)}]);`,
            `        if (exists && skipDuplicates) continue;`,
            `        rows.push({ ${sampleRowEntries.join(", ")}, ...entry } as unknown as ${modelDef.name}Row);`,
            `        count++;`,
            `      }`,
            `      return { count };`,
            `    },`,
            `    async update({ where, data }: { readonly where: Record<string, unknown>; readonly data: Record<string, unknown> }) {`,
            `      const idx = rows.findIndex((r) => matches(r as unknown as Record<string, unknown>, where));`,
            `      if (idx === -1) throw new Error("Not found");`,
            `      const current = rows[idx]! as unknown as Record<string, unknown>;`,
            `      const next: Record<string, unknown> = { ...current };`,
            `      for (const [k, v] of Object.entries(data)) {`,
            `        next[k] = typeof v === "object" && v !== null && "increment" in v ? Number(current[k] ?? 0) + Number((v as { increment: number }).increment) : v;`,
            `      }`,
            `      rows[idx] = next as unknown as ${modelDef.name}Row;`,
            `      return rows[idx]!;`,
            `    },`,
            `    async updateMany({ where, data }: { readonly where: Record<string, unknown>; readonly data: Record<string, unknown> }) {`,
            `      let count = 0;`,
            `      rows = rows.map((row) => {`,
            `        const current = row as unknown as Record<string, unknown>;`,
            `        if (!matches(current, where)) return row;`,
            `        count++;`,
            `        const next: Record<string, unknown> = { ...current };`,
            `        for (const [k, v] of Object.entries(data)) {`,
            `          next[k] = typeof v === "object" && v !== null && "increment" in v ? Number(current[k] ?? 0) + Number((v as { increment: number }).increment) : v;`,
            `        }`,
            `        return next as unknown as ${modelDef.name}Row;`,
            `      });`,
            `      return { count };`,
            `    },`,
            `    async delete({ where }: { readonly where: Record<string, unknown> }) {`,
            `      const idx = rows.findIndex((r) => matches(r as unknown as Record<string, unknown>, where));`,
            `      if (idx === -1) throw new Error("Not found");`,
            `      return rows.splice(idx, 1)[0]!;`,
            `    },`,
            `    async deleteMany(args?: { readonly where?: Record<string, unknown> }) {`,
            `      const before = rows.length;`,
            `      rows = rows.filter((r) => !matches(r as unknown as Record<string, unknown>, args?.where));`,
            `      return { count: before - rows.length };`,
            `    },`,
            `  };`,
            `  const store: CommandStore<GeneratedCommandTx> = {`,
            `    async transaction(run) {`,
            `      const pending = structuredClone(records);`,
            `      const tx = {`,
            `        db: { ${modelCamel}: delegate },`,
            `        lock: async () => {},`,
            `        readFunction: async () => null,`,
            `        readFunctionByRow: async () => null,`,
            `        callFunction: async () => null,`,
            `      } as unknown as GeneratedCommandTx;`,
            `      const value = await run({`,
            `        transaction: tx,`,
            `        lock: async () => {},`,
            `        read: async (ref) => pending.get(refKey(ref)) ?? null,`,
            `        insert: async (record) => { pending.set(refKey(record.receipt), record); },`,
            `        confirm: async () => { throw new Error("Not transactional"); },`,
            `        markUnknown: async () => { throw new Error("Not transactional"); },`,
            `        audit: async () => {},`,
            `        completeAudit: async () => { throw new Error("Not transactional"); },`,
            `      });`,
            `      records = pending;`,
            `      return value;`,
            `    },`,
            `  };`,
            `  return { store };`,
            `}`,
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
                `    const { store } = createMemoryTestStore();`,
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

        if (hasApprove) {
            const approveInputExpr = hasVersion ? `{ id: "item-1", expectedVersion: 1 }` : `{ id: "item-1" }`;
            const staleApproveExpr = hasVersion ? `{ id: "item-1", expectedVersion: 1 }` : `{ id: "item-1" }`;
            testLines.push(
                "",
                `  test("Approve${modelDef.name} applies transition and detects conflict", async () => {`,
                `    const seed: ${modelDef.name}Row = { ${sampleRowEntries.join(", ")} };`,
                `    const { store } = createMemoryTestStore([seed]);`,
                `    const cmd = new Approve${modelDef.name}(store, allowed);`,
                `    const receipt = await cmd.execute(identity, "approve-1", ${approveInputExpr});`,
                `    expect(receipt.status).toBe("confirmed");`,
                `    if (receipt.status !== "confirmed") throw new Error("Expected confirmed receipt");`,
                `    expect(receipt.result.outcome).toBe("applied");`,
                ...(hasVersion || hasState
                    ? [
                        `    const conflict = await cmd.execute(identity, "approve-2", ${staleApproveExpr});`,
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
    const modulePath = `${dir}/${slug}/${slug}.module.ts`;
    const moduleSymbol = `${className}Module`;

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
        {
            path: `${dir}/${slug}/${slug}.contracts.ts`,
            content: contractLines.join("\n"),
        },
        {
            path: `${dir}/${slug}/${slug}.commands.ts`,
            content: commandLines.join("\n"),
        },
        {
            path: modulePath,
            content: moduleLines.join("\n"),
        },
        {
            path: `${dir}/${slug}/${slug}.test.ts`,
            content: testLines.join("\n"),
        },
        {
            path: migrationCandidatePath,
            content: buildMigrationCandidateSql(modelDef, grants.sql),
        },
    ];

    return {
        slug,
        modelName: modelDef.name,
        modulePath,
        moduleSymbol,
        files,
        migrationCandidatePath,
        ops,
        modelFields: fieldNames,
    };
}

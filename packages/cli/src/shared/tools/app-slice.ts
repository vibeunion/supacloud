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
import {
    DEFAULT_SLICE_OPERATIONS,
    SYSTEM_CREATE_EXCLUDED,
    type SliceGeneratorInput,
    type SliceOperation,
    type SliceScaffoldResult,
    type SliceScaffoldWrite,
    buildMigrationCandidateSql,
    camelCase,
    defaultLiteralForField,
    extractCompoundIdFields,
    extractModelForeignKeys,
    extractModelRelations,
    pascalCase,
    pluralizeModelSlug,
    safeRelativeInsideRoot,
    upperSnake,
} from "./app-slice-helpers";
export {
    DEFAULT_SLICE_OPERATIONS,
    SLICE_OPERATIONS,
    type SliceOperation,
    type ModelForeignKeySpec,
    type SliceGeneratorInput,
    type SliceScaffoldWrite,
    type SliceScaffoldResult,
    SYSTEM_CREATE_EXCLUDED,
    pascalCase,
    camelCase,
    upperSnake,
    pluralizeModelSlug,
    parseSliceOperations,
    safeRelativeInsideRoot,
    sqlTypeForField,
    defaultLiteralForField,
    extractCompoundIdFields,
    defaultSqlExprForField,
    extractModelForeignKeys,
    type SliceModelRelations,
    extractModelRelations,
    buildStorageBucketRlsSql,
    statementTargetsQualifiedTable,
    buildMigrationCandidateSql,
    syncSliceRpcCapability,
    syncSliceSupacloudConfig,
    syncSliceDbModulesContent,
} from "./app-slice-helpers";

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
        `// Swap createInMemoryModelCommandStore() for createLiteDevHost() from @supacloud/host to run against live Lite PostgreSQL.`,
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

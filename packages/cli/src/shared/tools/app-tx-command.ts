import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import {
    compileDataCatalog,
    generateModelSchemasFromCatalog,
    generateTypedCommandTxFromCatalog,
    type DataCatalogDocument,
} from "@supacloud/compiler";
import {
    camelCase,
    defaultLiteralForField,
    extractModelRelations,
    pascalCase,
    safeRelativeInsideRoot,
    SYSTEM_CREATE_EXCLUDED,
    upperSnake,
    type SliceScaffoldWrite,
} from "./app-slice";

export interface TxCommandGeneratorInput {
    readonly root: string;
    readonly name: string;
    readonly models: readonly string[];
    readonly permission: string;
    readonly rpc?: string;
    readonly zmodelPath?: string;
    readonly dir?: string;
    readonly outDir?: string;
}

export interface TxCommandScaffoldResult {
    readonly slug: string;
    readonly className: string;
    readonly models: readonly string[];
    readonly modulePath: string;
    readonly moduleSymbol: string;
    readonly files: readonly SliceScaffoldWrite[];
}

type CatalogModel = DataCatalogDocument["models"][number];
type CatalogField = CatalogModel["fields"][number];

interface ParticipatingModelSpec {
    readonly model: CatalogModel;
    readonly modelCamel: string;
    readonly scalarFields: readonly CatalogField[];
    readonly idField: string;
    readonly idIsInt: boolean;
    readonly hasTenantId: boolean;
    readonly hasOwnerId: boolean;
    readonly stateField?: { readonly name: string; readonly draftLiteral: string };
    readonly hasVersion: boolean;
    readonly createPickFields: readonly string[];
    readonly autoLinkedFks: readonly {
        readonly fkFieldName: string;
        readonly parentModelName: string;
        readonly parentModelCamel: string;
        readonly parentRefField: string;
    }[];
}

export function parseTxCommandModels(raw: string | readonly string[] | undefined): string[] {
    const tokens = Array.isArray(raw)
        ? raw.flatMap((entry) => entry.split(","))
        : typeof raw === "string"
            ? raw.split(",")
            : [];
    const unique: string[] = [];
    for (const token of tokens) {
        const name = token.trim();
        if (!name) continue;
        if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
            throw new Error(`--models entries must be valid ZModel identifiers: ${JSON.stringify(name)}`);
        }
        if (!unique.includes(name)) unique.push(name);
    }
    if (unique.length < 2) {
        throw new Error(`app generate --kind tx-command requires at least 2 distinct models in --models (got ${unique.length})`);
    }
    return unique;
}

function resolveRefFieldName(targetModel: CatalogModel, targetColumn: string): string {
    const scalarFields = targetModel.fields.filter((f) => !f.ignored && f.kind !== "relation");
    return scalarFields.find((f) => f.column === targetColumn)?.name
        ?? scalarFields.find((f) => f.id)?.name
        ?? "id";
}

function sortModelsParentFirst(models: readonly ParticipatingModelSpec[]): ParticipatingModelSpec[] {
    const remaining = [...models];
    const ordered: ParticipatingModelSpec[] = [];
    const placed = new Set<string>();
    while (remaining.length > 0) {
        let idx = remaining.findIndex((spec) =>
            spec.autoLinkedFks.every((fk) => fk.parentModelName === spec.model.name || placed.has(fk.parentModelName)),
        );
        if (idx === -1) idx = 0;
        const [picked] = remaining.splice(idx, 1);
        if (picked) {
            ordered.push(picked);
            placed.add(picked.model.name);
        }
    }
    return ordered;
}

export async function buildTxCommandScaffold(input: TxCommandGeneratorInput): Promise<TxCommandScaffoldResult> {
    const root = resolve(input.root);
    const slug = input.name.trim();
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(slug)) {
        throw new Error(`--name for tx-command must be a valid slug identifier: ${JSON.stringify(input.name)}`);
    }
    const permission = input.permission.trim();
    if (!permission) {
        throw new Error("--permission is required for tx-command generation; permissions are never inferred");
    }
    const requestedModels = parseTxCommandModels(input.models);

    const zmodelRelInput = input.zmodelPath?.trim() || "zenstack/schema.zmodel";
    const zmodel = safeRelativeInsideRoot(root, zmodelRelInput, "--zmodel");
    if (!existsSync(zmodel.abs)) {
        throw new Error(`ZenStack schema not found: ${zmodel.rel}`);
    }

    const dir = (input.dir?.trim() || "src/features").replaceAll("\\", "/").replace(/\/+$/, "");
    const outDir = (input.outDir?.trim() || "generated").replaceAll("\\", "/").replace(/\/+$/, "");

    const source = await readFile(zmodel.abs, "utf8");
    const catalog = await compileDataCatalog({
        source,
        schemaPath: zmodel.rel,
        restExecution: "postrust",
    });

    const enumValues = new Map<string, readonly string[]>(
        catalog.enums.map((e) => [e.name, e.values.map((v) => v.value)]),
    );
    const catalogModelByName = new Map(catalog.models.filter((m) => !m.ignored).map((m) => [m.name, m]));
    const requestedSet = new Set(requestedModels);

    const specsRaw: ParticipatingModelSpec[] = requestedModels.map((modelName) => {
        const modelDef = catalogModelByName.get(modelName);
        if (!modelDef) {
            const available = [...catalogModelByName.keys()];
            throw new Error(
                `Model ${JSON.stringify(modelName)} not found (or @ignore) in ${zmodel.rel}. Available models: ${available.join(", ") || "(none)"}`,
            );
        }
        const scalarFields = modelDef.fields.filter((f) => !f.ignored && f.kind !== "relation");
        if (scalarFields.length === 0) {
            throw new Error(`Model ${modelName} has no scalar columns to write`);
        }
        const fieldNames = scalarFields.map((f) => f.name);
        const idFieldDef = scalarFields.find((f) => f.id) ?? scalarFields.find((f) => f.name === "id") ?? scalarFields[0]!;
        const stateFieldRaw = scalarFields.find((f) => f.name === "state")
            ?? scalarFields.find((f) => f.name === "status");
        const stateField = stateFieldRaw
            ? {
                name: stateFieldRaw.name,
                draftLiteral: stateFieldRaw.kind === "enum"
                    ? JSON.stringify(enumValues.get(stateFieldRaw.typeName)?.[0] ?? "draft")
                    : JSON.stringify("draft"),
            }
            : undefined;
        const createPickFields = scalarFields
            .filter((f) => !SYSTEM_CREATE_EXCLUDED.has(f.name))
            .map((f) => f.name);
        if (createPickFields.length === 0) {
            createPickFields.push(idFieldDef.name);
        }
        const rels = extractModelRelations(source, catalog, modelDef.name);
        const autoLinkedFks = rels.outgoing
            .filter((rel) => requestedSet.has(rel.targetModel) && createPickFields.includes(rel.fieldName))
            .map((rel) => {
                const targetCatalog = catalogModelByName.get(rel.targetModel)!;
                return {
                    fkFieldName: rel.fieldName,
                    parentModelName: rel.targetModel,
                    parentModelCamel: camelCase(rel.targetModel),
                    parentRefField: resolveRefFieldName(targetCatalog, rel.targetColumn),
                };
            });

        return {
            model: modelDef,
            modelCamel: camelCase(modelDef.name),
            scalarFields,
            idField: idFieldDef.name,
            idIsInt: idFieldDef.typeName === "Int",
            hasTenantId: fieldNames.includes("tenantId"),
            hasOwnerId: fieldNames.includes("ownerId"),
            ...(stateField ? { stateField } : {}),
            hasVersion: fieldNames.includes("version"),
            createPickFields,
            autoLinkedFks,
        };
    });

    const specs = sortModelsParentFirst(specsRaw);
    const className = pascalCase(slug);
    const portToken = upperSnake(slug);
    const featureDirAbs = resolve(root, dir, slug);
    const generatedDirAbs = resolve(root, outDir);
    let genImportBase = relative(featureDirAbs, generatedDirAbs).replaceAll("\\", "/");
    if (!genImportBase.startsWith(".")) genImportBase = `./${genImportBase}`;

    const schemaImports = specs.map((s) => `${s.model.name}Schema`);
    const summaryBlockLines: string[] = [];
    const inputBlockLines: string[] = [];

    for (const spec of specs) {
        const fieldNames = spec.scalarFields.map((f) => f.name);
        const autoFkNames = new Set(spec.autoLinkedFks.map((fk) => fk.fkFieldName));
        const requiredPick = spec.createPickFields.filter((f) => !autoFkNames.has(f));
        summaryBlockLines.push(
            `export const ${className}${spec.model.name}Summary = Type.Pick(`,
            `  ${spec.model.name}Schema,`,
            `  [${fieldNames.map((n) => JSON.stringify(n)).join(", ")}],`,
            `  { additionalProperties: false },`,
            `);`,
            `export type ${className}${spec.model.name}Summary = Static<typeof ${className}${spec.model.name}Summary>;`,
            "",
        );
        const inputProps = [
            ...requiredPick.map((name) => `  ${name}: ${spec.model.name}Schema.properties.${name},`),
            ...spec.autoLinkedFks.map(
                (fk) => `  ${fk.fkFieldName}: Type.Optional(${spec.model.name}Schema.properties.${fk.fkFieldName}),`,
            ),
        ];
        inputBlockLines.push(
            `export const ${className}${spec.model.name}Input = Type.Object({`,
            ...inputProps,
            `}, { additionalProperties: false });`,
            `export type ${className}${spec.model.name}Input = Static<typeof ${className}${spec.model.name}Input>;`,
            "",
        );
    }

    const inputCompositeProps = specs.map((s) => `  ${s.modelCamel}: ${className}${s.model.name}Input,`);
    const decisionResultProps = specs.map(
        (s) => `  ${s.modelCamel}: Type.Union([${className}${s.model.name}Summary, Type.Null()]),`,
    );

    const contractsContent = [
        `import { Type, type Static } from "typebox";`,
        `import { ${schemaImports.join(", ")} } from "${genImportBase}/models.schema";`,
        "",
        ...summaryBlockLines,
        ...inputBlockLines,
        `export const ${className}Input = Type.Object({`,
        ...inputCompositeProps,
        `}, { additionalProperties: false });`,
        `export type ${className}Input = Static<typeof ${className}Input>;`,
        "",
        `export const ${className}KeyHeaders = Type.Object({`,
        `  "idempotency-key": Type.String({ minLength: 1, maxLength: 512 }),`,
        `});`,
        "",
        `export const ${className}Decision = Type.Object({`,
        `  outcome: Type.Union([Type.Literal("applied"), Type.Literal("conflict")]),`,
        ...decisionResultProps,
        `}, { additionalProperties: false });`,
        `export type ${className}Decision = Static<typeof ${className}Decision>;`,
        "",
        `export const ${className}Receipt = Type.Object({`,
        `  tenantId: Type.String(),`,
        `  actorId: Type.String(),`,
        `  command: Type.String(),`,
        `  operationId: Type.String({ minLength: 1 }),`,
        `  dispatchKey: Type.String(),`,
        `  status: Type.Literal("confirmed"),`,
        `  audit: Type.Literal("complete"),`,
        `  result: ${className}Decision,`,
        `}, { additionalProperties: false });`,
        `export type ${className}Receipt = Static<typeof ${className}Receipt>;`,
        "",
        `export interface ${className}Port {`,
        `  execute(context: unknown, idempotencyKey: string, input: ${className}Input): Promise<${className}Receipt>;`,
        `}`,
        "",
    ].join("\n");

    const nullDecisionExpr = `{ outcome: "conflict", ${specs.map((s) => `${s.modelCamel}: null`).join(", ")} }`;
    const appliedDecisionExpr = `{ outcome: "applied", ${specs.map((s) => `${s.modelCamel}: ${s.modelCamel}Item`).join(", ")} }`;

    const runStepLines: string[] = [];
    const createdByModel = new Map<string, string>();
    for (let idx = 0; idx < specs.length; idx += 1) {
        const spec = specs[idx]!;
        const autoFkNames = new Set(spec.autoLinkedFks.map((fk) => fk.fkFieldName));
        const nonAutoFields = spec.createPickFields.filter((f) => !autoFkNames.has(f));
        const dataParts: string[] = nonAutoFields.map(
            (name) => `${name}: input.${spec.modelCamel}.${name}`,
        );
        for (const fk of spec.autoLinkedFks) {
            const parentVar = createdByModel.get(fk.parentModelName);
            if (parentVar) {
                dataParts.push(
                    `${fk.fkFieldName}: input.${spec.modelCamel}.${fk.fkFieldName} ?? ${parentVar}.${fk.parentRefField}`,
                );
            }
        }
        if (spec.hasTenantId) dataParts.push("tenantId: ctx.principal.tenantId");
        if (spec.hasOwnerId) dataParts.push("ownerId: ctx.principal.id");
        if (spec.stateField) dataParts.push(`${spec.stateField.name}: ${spec.stateField.draftLiteral}`);
        if (spec.hasVersion) dataParts.push("version: 1");

        const whereClause = spec.hasTenantId
            ? `{ tenantId: ctx.principal.tenantId, ${spec.idField}: input.${spec.modelCamel}.${spec.idField} }`
            : `{ ${spec.idField}: input.${spec.modelCamel}.${spec.idField} }`;
        const itemVar = `${spec.modelCamel}Item`;
        const createdVar = `${spec.modelCamel}Created`;
        createdByModel.set(spec.model.name, itemVar);

        runStepLines.push(
            `    const ${createdVar} = await ctx.db.${spec.modelCamel}.createMany({`,
            `      data: [{ ${dataParts.join(", ")} }],`,
            `      skipDuplicates: true,`,
            `    });`,
            idx === 0
                ? `    if (${createdVar}.count !== 1) return ${nullDecisionExpr};`
                : `    if (${createdVar}.count !== 1) throw new Error(${JSON.stringify(`Atomic tx conflict creating ${spec.model.name}`)});`,
            `    const ${itemVar} = await ctx.db.${spec.modelCamel}.findFirst({ where: ${whereClause} });`,
            idx === 0
                ? `    if (!${itemVar}) return ${nullDecisionExpr};`
                : `    if (!${itemVar}) throw new Error(${JSON.stringify(`Atomic tx reload failed for ${spec.model.name}`)});`,
        );
    }

    const rpcOption = input.rpc ? `\n  rpc: ${JSON.stringify(input.rpc)},` : "";
    const auditIdExpr = specs
        .map((s) => `${s.modelCamel}Id: input.${s.modelCamel}.${s.idField}`)
        .join(", ");

    const commandsContent = [
        `import { Command, type ModelCommandPrincipal } from "@supacloud/app/core";`,
        `import { ModelCommand, type ModelCommandExecutionContext } from "@supacloud/commands";`,
        `import type { GeneratedCommandTx, GeneratedModelDb } from "${genImportBase}/tx";`,
        `import { ${className}Decision, ${className}Input } from "./${slug}.contracts";`,
        "",
        `@Command({`,
        `  name: ${JSON.stringify(`${slug}.execute`)},`,
        `  permission: ${JSON.stringify(permission)},${rpcOption}`,
        `  transaction: "required",`,
        `  idempotency: "required",`,
        `  audit: ${JSON.stringify(`${slug}.execute.decided`)},`,
        `})`,
        `export class ${className}TxCommand extends ModelCommand<`,
        `  typeof ${className}Input,`,
        `  typeof ${className}Decision,`,
        `  GeneratedModelDb,`,
        `  ModelCommandPrincipal,`,
        `  GeneratedCommandTx`,
        `> {`,
        `  readonly name = ${JSON.stringify(`${slug}.execute`)};`,
        `  readonly input = ${className}Input;`,
        `  readonly result = ${className}Decision;`,
        `  readonly auditEvent = ${JSON.stringify(`${slug}.execute.decided`)};`,
        `  override readonly permission = ${JSON.stringify(permission)};`,
        "",
        `  protected override auditDetails(input: ${className}Input, result: ${className}Decision) {`,
        `    return { ${auditIdExpr}, outcome: result.outcome };`,
        `  }`,
        "",
        `  async run(`,
        `    ctx: ModelCommandExecutionContext<GeneratedModelDb, ModelCommandPrincipal>,`,
        `    input: ${className}Input,`,
        `  ): Promise<${className}Decision> {`,
        ...runStepLines,
        `    return ${appliedDecisionExpr};`,
        `  }`,
        `}`,
        "",
    ].join("\n");

    const invalidateTags = specs.map((s) => JSON.stringify(`${camelCase(s.model.name)}s.list`)).join(", ");
    const moduleContent = [
        `import { Effect } from "effect";`,
        `import {`,
        `  Body,`,
        `  Controller,`,
        `  Headers,`,
        `  Inject,`,
        `  Injectable,`,
        `  InjectionToken,`,
        `  Module,`,
        `  Post,`,
        `  REQUEST_CONTEXT,`,
        `  STANDARD_GOVERNANCE_ERRORS,`,
        `  mapGovernanceError,`,
        `  type StandardGovernanceError,`,
        `} from "@supacloud/app/core";`,
        `import { ${className}TxCommand } from "./${slug}.commands";`,
        `import {`,
        `  ${className}Input,`,
        `  ${className}KeyHeaders,`,
        `  ${className}Receipt,`,
        `  type ${className}Port,`,
        `} from "./${slug}.contracts";`,
        "",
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
        `  @Post("/", {`,
        `    permission: ${JSON.stringify(permission)},`,
        `    body: ${className}Input,`,
        `    headers: ${className}KeyHeaders,`,
        `    idempotency: "required",`,
        `    invalidateTags: [${invalidateTags}],`,
        `    responses: { 200: ${className}Receipt },`,
        `    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },`,
        `  })`,
        `  execute(`,
        `    @Body() body: ${className}Input,`,
        `    @Headers("idempotency-key") key: string,`,
        `  ): Effect.Effect<${className}Receipt, StandardGovernanceError, never> {`,
        `    return Effect.tryPromise({ try: () => this.port.execute(this.context, key, body), catch: mapGovernanceError });`,
        `  }`,
        `}`,
        "",
        `@Module({`,
        `  name: ${JSON.stringify(slug)},`,
        `  tags: ["type:feature", "type:tx-command"],`,
        `  controllers: [${className}Controller],`,
        `  commands: [${className}TxCommand],`,
        `})`,
        `export class ${className}Module {}`,
        "",
    ].join("\n");

    // Sample inputs + multi-model in-memory store test
    const sampleModelPayloads = specs.map((spec) => {
        const autoFkNames = new Set(spec.autoLinkedFks.map((fk) => fk.fkFieldName));
        const entries = spec.createPickFields
            .filter((name) => !autoFkNames.has(name))
            .map((name) => {
                const field = spec.scalarFields.find((f) => f.name === name)!;
                if (name === spec.idField) {
                    return `${name}: ${spec.idIsInt ? "101" : JSON.stringify(`${spec.modelCamel}-1`)}`;
                }
                return `${name}: ${defaultLiteralForField(field, enumValues)}`;
            });
        return `    ${spec.modelCamel}: { ${entries.join(", ")} },`;
    });

    const sampleRowMaps = specs.map((spec) => `    ${spec.modelCamel}: new Map<string, Record<string, unknown>>(),`);
    const sampleDefaultsByModel = specs.map((spec) => {
        const defaultEntries = spec.scalarFields.map((f) => {
            if (f.name === "tenantId") return `tenantId: "tenant-1"`;
            if (f.name === "ownerId") return `ownerId: "user-1"`;
            if (spec.stateField && f.name === spec.stateField.name) return `${f.name}: ${spec.stateField.draftLiteral}`;
            if (f.name === "version") return `version: 1`;
            return `${f.name}: ${defaultLiteralForField(f, enumValues)}`;
        });
        return `    ${spec.modelCamel}: { ${defaultEntries.join(", ")} } as Record<string, unknown>,`;
    });

    const linkedFkAssertions: string[] = [];
    for (const spec of specs) {
        for (const fk of spec.autoLinkedFks) {
            linkedFkAssertions.push(
                `    expect(first.result.${spec.modelCamel}?.${fk.fkFieldName}).toBe(first.result.${fk.parentModelCamel}?.${fk.parentRefField});`,
            );
        }
    }

    const testContent = [
        `import { describe, expect, test } from "bun:test";`,
        `import { mapGovernanceError, type ModelCommandPrincipal } from "@supacloud/app/core";`,
        `import type { CommandStore, DurableCommandReceipt, OperationReference, StoredCommand } from "@supacloud/contracts";`,
        `import type { GeneratedCommandTx } from "${genImportBase}/tx";`,
        `import { ${className}TxCommand } from "./${slug}.commands";`,
        `import type { ${className}Input } from "./${slug}.contracts";`,
        "",
        `function createMultiModelTxStore() {`,
        `  let committed = {`,
        ...sampleRowMaps,
        `  };`,
        `  const defaults: Record<string, Record<string, unknown>> = {`,
        ...sampleDefaultsByModel,
        `  };`,
        `  let records = new Map<string, StoredCommand>();`,
        `  const key = (ref: OperationReference) => JSON.stringify([ref.tenantId, ref.actorId, ref.command, ref.operationId]);`,
        `  const store: CommandStore<GeneratedCommandTx> = {`,
        `    async transaction(run) {`,
        `      const draftRows: Record<string, Map<string, Record<string, unknown>>> = {`,
        ...specs.map(
            (s) => `        ${s.modelCamel}: new Map([...committed.${s.modelCamel}.entries()].map(([k, v]) => [k, structuredClone(v)])),`,
        ),
        `      };`,
        `      const draftRecords = new Map([...records.entries()].map(([k, v]) => [k, structuredClone(v)]));`,
        `      const makeDelegate = (modelKey: string) => ({`,
        `        async createMany(args: { readonly data: readonly Record<string, unknown>[]; readonly skipDuplicates?: boolean }) {`,
        `          const table = draftRows[modelKey]!;`,
        `          let count = 0;`,
        `          for (const entry of args.data) {`,
        `            const row = { ...defaults[modelKey], ...entry };`,
        `            const id = String(row["id"] ?? crypto.randomUUID());`,
        `            if (args.skipDuplicates && table.has(id)) continue;`,
        `            table.set(id, row);`,
        `            count += 1;`,
        `          }`,
        `          return { count };`,
        `        },`,
        `        async findFirst(args?: { readonly where?: Record<string, unknown> }) {`,
        `          const table = draftRows[modelKey]!;`,
        `          const where = args?.where ?? {};`,
        `          for (const row of table.values()) {`,
        `            if (Object.entries(where).every(([k, v]) => v === undefined || row[k] === v)) return structuredClone(row);`,
        `          }`,
        `          return null;`,
        `        },`,
        `      });`,
        `      const db = Object.fromEntries(Object.keys(draftRows).map((k) => [k, makeDelegate(k)]));`,
        `      const tx = { db, lock: async () => {}, readFunction: async () => null, readFunctionByRow: async () => null, callFunction: async () => null } as unknown as GeneratedCommandTx;`,
        `      const out = await run({`,
        `        transaction: tx,`,
        `        async lock() {},`,
        `        async read(ref) { return draftRecords.get(key(ref)) ?? null; },`,
        `        async insert(rec) {`,
        `          draftRecords.set(key(rec.receipt), structuredClone(rec));`,
        `        },`,
        `        async confirm(ref, result) {`,
        `          const prev = draftRecords.get(key(ref));`,
        `          if (!prev) throw new Error("Missing pending command record");`,
        `          const receipt: DurableCommandReceipt<unknown> = {`,
        `            tenantId: prev.receipt.tenantId,`,
        `            actorId: prev.receipt.actorId,`,
        `            command: prev.receipt.command,`,
        `            operationId: prev.receipt.operationId,`,
        `            dispatchKey: prev.receipt.dispatchKey,`,
        `            status: "confirmed",`,
        `            audit: "complete",`,
        `            result,`,
        `          };`,
        `          draftRecords.set(key(ref), { ...prev, receipt });`,
        `        },`,
        `        async markUnknown(ref) {`,
        `          const prev = draftRecords.get(key(ref));`,
        `          if (!prev) return;`,
        `          const receipt: DurableCommandReceipt<unknown> = {`,
        `            tenantId: prev.receipt.tenantId,`,
        `            actorId: prev.receipt.actorId,`,
        `            command: prev.receipt.command,`,
        `            operationId: prev.receipt.operationId,`,
        `            dispatchKey: prev.receipt.dispatchKey,`,
        `            status: "unknown",`,
        `            audit: "pending",`,
        `          };`,
        `          draftRecords.set(key(ref), { ...prev, receipt });`,
        `        },`,
        `        async audit() {},`,
        `        async completeAudit() {},`,
        `      });`,
        `      committed = draftRows as typeof committed;`,
        `      records = draftRecords;`,
        `      return out;`,
        `    },`,
        `  };`,
        `  return { store, rows: () => committed };`,
        `}`,
        "",
        `describe(${JSON.stringify(`${slug} tx-command`)}, () => {`,
        `  const identity = { tenantId: "tenant-1", actorId: "user-1" };`,
        `  const allowed: ModelCommandPrincipal = { id: "user-1", tenantId: "tenant-1", permissions: [${JSON.stringify(permission)}] };`,
        `  const denied: ModelCommandPrincipal = { id: "user-1", tenantId: "tenant-1", permissions: [] };`,
        `  const sampleInput: ${className}Input = {`,
        ...sampleModelPayloads,
        `  };`,
        "",
        `  test("${className}TxCommand persists all models atomically, replays idempotently, and enforces permissions", async () => {`,
        `    const mem = createMultiModelTxStore();`,
        `    const cmd = new ${className}TxCommand(mem.store, allowed);`,
        `    const first = await cmd.execute(identity, "tx-1", sampleInput);`,
        `    expect(first.status).toBe("confirmed");`,
        `    if (first.status !== "confirmed") throw new Error("Expected confirmed receipt");`,
        `    expect(first.result.outcome).toBe("applied");`,
        ...specs.map((s) => `    expect(mem.rows().${s.modelCamel}.size).toBe(1);`),
        ...linkedFkAssertions,
        `    const replay = await cmd.execute(identity, "tx-1", sampleInput);`,
        `    expect(replay).toEqual(first);`,
        `    const unauth = new ${className}TxCommand(mem.store, denied);`,
        `    await expect(unauth.execute(identity, "tx-2", sampleInput)).rejects.toMatchObject({ code: "COMMAND_REJECTED" });`,
        `  });`,
        "",
        `  test("mapGovernanceError fails closed on unknown errors", () => {`,
        `    expect(mapGovernanceError(new Error("boom"))).toEqual({ _tag: "COMMAND_UNAVAILABLE" });`,
        `    expect(mapGovernanceError({ code: "PERMISSION_DENIED" })).toEqual({ _tag: "PERMISSION_DENIED" });`,
        `  });`,
        `});`,
        "",
    ].join("\n");

    const modulePath = `${dir}/${slug}/${slug}.module.ts`;
    const moduleSymbol = `${className}Module`;
    return {
        slug,
        className,
        models: specs.map((s) => s.model.name),
        modulePath,
        moduleSymbol,
        files: [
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
                content: contractsContent,
            },
            {
                path: `${dir}/${slug}/${slug}.commands.ts`,
                content: commandsContent,
            },
            {
                path: modulePath,
                content: moduleContent,
            },
            {
                path: `${dir}/${slug}/${slug}.test.ts`,
                content: testContent,
            },
        ],
    };
}

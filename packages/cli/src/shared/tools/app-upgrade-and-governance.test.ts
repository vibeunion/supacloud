import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compileDataCatalog, renderDataCatalog } from "@supacloud/compiler";
import { runAppTool } from "./app-tools";

const createdDirs: string[] = [];

function createTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    createdDirs.push(dir);
    return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) {
        const full = join(root, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, "utf8");
    }
}

afterEach(() => {
    while (createdDirs.length > 0) {
        const dir = createdDirs.pop();
        if (dir) rmSync(dir, { recursive: true, force: true });
    }
});

describe("app upgrade, client-sdk, with_tests, and governance integration", () => {
    test("client-sdk generates strongly-typed Python, Go, and Dart clients from catalog + OpenAPI schemas", async () => {
        const root = createTempDir("supacloud-cli-sdk-");
        const catalogDoc = await compileDataCatalog({
            source: `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}
model Order {
  id String @id @default(uuid())
  totalCents Int @map("total_cents")
  @@schema("public")
  @@map("orders")
}
`,
            schemaPath: "zenstack/schema.zmodel",
            restExecution: "postrust",
        });
        writeFiles(root, {
            "data-catalog.json": renderDataCatalog(catalogDoc),
            "openapi.json": JSON.stringify({
                openapi: "3.1.0",
                info: { title: "Shop API", version: "1.0.0" },
                components: {
                    schemas: {
                        CreateOrderInput: {
                            type: "object",
                            required: ["totalCents"],
                            properties: {
                                totalCents: { type: "integer" },
                                note: { type: "string" },
                            },
                        },
                        OrderReceipt: {
                            type: "object",
                            required: ["id"],
                            properties: {
                                id: { type: "string" },
                            },
                        },
                    },
                },
                paths: {
                    "/orders": {
                        post: {
                            operationId: "createOrder",
                            requestBody: {
                                content: {
                                    "application/json": {
                                        schema: { $ref: "#/components/schemas/CreateOrderInput" },
                                    },
                                },
                            },
                            responses: {
                                "200": {
                                    description: "OK",
                                    content: {
                                        "application/json": {
                                            schema: { $ref: "#/components/schemas/OrderReceipt" },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            }),
        });

        const pyPreview = await runAppTool({
            action: "client-sdk",
            root,
            lang: "python",
            catalog: "data-catalog.json",
            openapi: "openapi.json",
            package_name: "demo_sdk",
            format: "json",
        });
        expect(pyPreview.isError).toBe(false);
        const pyData = JSON.parse(pyPreview.content[0]!.text) as { filename: string; content: string };
        expect(pyData.filename).toBe("supacloud_client.py");
        expect(pyData.content).toContain("class CreateOrderInput:");
        expect(pyData.content).toContain("def create_order");

        const goWrite = await runAppTool({
            action: "client-sdk",
            root,
            lang: "go",
            catalog: "data-catalog.json",
            openapi: "openapi.json",
            package_name: "demosdk",
            out_dir: "sdks/go",
            format: "json",
        });
        expect(goWrite.isError).toBe(false);
        const goOutFile = join(root, "sdks/go/supacloud_client.go");
        expect(existsSync(goOutFile)).toBe(true);
        const goCode = readFileSync(goOutFile, "utf8");
        expect(goCode).toContain("package demosdk");
        expect(goCode).toContain("type CreateOrderInput struct");

        const dartWrite = await runAppTool({
            action: "client-sdk",
            root,
            lang: "dart",
            catalog: "data-catalog.json",
            openapi: "openapi.json",
            out_dir: "sdks/dart",
            format: "json",
        });
        expect(dartWrite.isError).toBe(false);
        const dartOutFile = join(root, "sdks/dart/supacloud_client.dart");
        expect(existsSync(dartOutFile)).toBe(true);
        expect(readFileSync(dartOutFile, "utf8")).toContain("class CreateOrderInput");
    });

    test("upgrade previews compiler migration assessment and dry-run codemod status", async () => {
        const root = createTempDir("supacloud-cli-upgrade-");
        writeFiles(root, {
            "package.json": JSON.stringify({
                name: "upgrade-fixture",
                private: true,
                dependencies: { "@supacloud/app": "0.0.0" },
            }),
            "tsconfig.json": JSON.stringify({
                compilerOptions: {
                    target: "ES2022",
                    module: "ESNext",
                    moduleResolution: "bundler",
                    paths: { "@supacloud/app": ["./src/runtime.ts"] },
                    experimentalDecorators: true,
                    strict: true,
                },
            }),
            "src/runtime.ts": `export function Injectable(): ClassDecorator { return () => {}; }
export function Module(_o: Record<string, unknown>): ClassDecorator { return () => {}; }
`,
            "src/app.module.ts": `import { Module } from "./runtime";
@Module({ name: "app" })
export class AppModule {}
`,
        });

        const res = await runAppTool({
            action: "upgrade",
            root,
            write: false,
            format: "json",
        });
        const payload = JSON.parse(res.content[0]!.text) as {
            version: number;
            dryRun: boolean;
            status: string;
            migrations: { files: unknown[]; changedFiles: string[] };
        };
        expect(payload.version).toBe(1);
        expect(payload.dryRun).toBe(true);
        expect(Array.isArray(payload.migrations.files)).toBe(true);
        expect(payload.migrations.changedFiles).toEqual([]);
    });

    test("generate feature --with_tests previews @supacloud/testing test scaffold", async () => {
        const root = createTempDir("supacloud-cli-feature-tests-");
        writeFiles(root, {
            "package.json": JSON.stringify({
                name: "feature-fixture",
                dependencies: { "@supacloud/app": "0.0.0", "@supacloud/elysia": "0.0.0", "@supacloud/testing": "0.0.0" },
            }),
            "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", strict: true } }),
            "supacloud.config.ts": `export default { root: "src", outDir: "generated" };\n`,
            "src/db/types.ts": `export interface InvoiceRow { id: string; status: string; }\n`,
        });

        const res = await runAppTool({
            action: "generate",
            kind: "feature",
            name: "invoice",
            root,
            permission: "invoice.write",
            read_permission: "invoice.read",
            rpc: "rpc.invoice.write",
            database_source: "src/db/types.ts",
            database_table: "public.invoices",
            database_type: "InvoiceRow",
            with_tests: true,
            dry_run: true,
            format: "json",
        });
        expect(res.isError).toBe(false);
        const payload = JSON.parse(res.content[0]!.text) as {
            changes?: Array<{ path: string; content?: string }>;
        };
        const paths = (payload.changes ?? []).map((item) => item.path);
        const testingWrite = (payload.changes ?? []).find((item) => item.path.endsWith(".governance.test.ts"));
        expect(paths.some((p) => p.includes("invoice/invoice.feature.ts"))).toBe(true);
        expect(testingWrite).toBeDefined();
        expect(testingWrite?.content).toContain("@supacloud/testing");
        expect(testingWrite?.content).toContain("public.invoices");
    });

    test("check surfaces SC4105 aspect governance error when ReadCache aspect is bound to a Command", async () => {
        const root = createTempDir("supacloud-cli-check-aspect-");
        writeFiles(root, {
            "package.json": JSON.stringify({
                name: "aspect-lint-fixture",
                dependencies: { "@supacloud/app": "0.0.0", "elysia": "1.4.30" },
            }),
            "tsconfig.json": JSON.stringify({
                compilerOptions: {
                    target: "ES2022",
                    module: "ESNext",
                    moduleResolution: "bundler",
                    paths: { "@supacloud/app": ["./src/runtime.ts"] },
                    experimentalDecorators: true,
                    strict: true,
                },
            }),
            "supacloud.config.ts": `export default { root: "src", outDir: "generated" };\n`,
            "src/runtime.ts": `export function Injectable(): ClassDecorator { return () => {}; }
export function Module(_o: Record<string, unknown>): ClassDecorator { return () => {}; }
export function Command(_o: Record<string, unknown>): ClassDecorator { return () => {}; }
`,
            "src/aspects.ts": `export function readCacheAspect(_ctx: unknown, next: () => unknown) { return next(); }\n`,
            "src/features/order/create-order.command.ts": `import { Command } from "../../runtime";
import { readCacheAspect } from "../../aspects";

@Command({
  name: "order.create",
  permission: "order.create",
  aspects: [readCacheAspect],
})
export class CreateOrderCommand {
  execute() { return { ok: true }; }
}
`,
            "src/features/order/order.module.ts": `import { Module } from "../../runtime";
import { CreateOrderCommand } from "./create-order.command";

@Module({
  name: "order",
  commands: [CreateOrderCommand],
})
export class OrderModule {}
`,
        });

        const res = await runAppTool({
            action: "check",
            root,
            format: "json",
        });
        expect(res.isError).toBe(true);
        const payload = JSON.parse(res.content[0]!.text) as {
            ok: boolean;
            diagnostics: Array<{ errorCode?: string; code: string }>;
        };
        expect(payload.ok).toBe(false);
        expect(payload.diagnostics.some((d) => d.errorCode === "SC4105")).toBe(true);
    });
});

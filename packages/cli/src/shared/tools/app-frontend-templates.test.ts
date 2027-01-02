import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeAppProject } from "./app-starter";
import { buildMembersScaffold } from "./app-members";
import { buildSliceScaffold, syncSliceDbModulesContent } from "./app-slice";
import { detectProjectFrontendFramework, resolveFrontendFramework, syncSliceFrontendRegistry } from "./app-frontend-templates";

const tempDirs: string[] = [];

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true });
    }
});

async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

const SAMPLE_ZMODEL = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

plugin policy {
  provider = "@zenstackhq/plugin-policy"
}

type Principal {
  id String
  tenantId String
  @@auth()
}

enum OrderState {
  draft
  approved
}

model Order {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  title String
  notes String?
  amount Int @default(10)
  state OrderState @default(draft)
  version Int @default(1)
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
}
`;

describe("multi-framework frontend templates (React, Vue 3, Svelte 5, none)", () => {
    test("resolveFrontendFramework normalizes values and rejects unknown frameworks", () => {
        expect(resolveFrontendFramework(undefined, "react")).toBe("react");
        expect(resolveFrontendFramework("VUE")).toBe("vue");
        expect(resolveFrontendFramework("svelte")).toBe("svelte");
        expect(resolveFrontendFramework("none")).toBe("none");
        expect(() => resolveFrontendFramework("angular")).toThrow("Unknown frontend framework");
    });

    test("initializeAppProject supports minimal with react (default), vue, svelte, and none", async () => {
        for (const fw of ["react", "vue", "svelte"] as const) {
            const root = await makeTempDir(`minimal-${fw}-`);
            await initializeAppProject({ root, name: `demo-${fw}`, template: "minimal", frontend: fw });

            expect(existsSync(join(root, "web/package.json"))).toBe(true);
            expect(existsSync(join(root, "web/vite.config.ts"))).toBe(true);
            expect(existsSync(join(root, "web/src/styles/tokens.css"))).toBe(true);
            expect(existsSync(join(root, "web/src/lib/ui-primitives.ts"))).toBe(true);
            expect(existsSync(join(root, "supabase/db/modules.ts"))).toBe(true);
            expect(existsSync(join(root, "supacloud.apphost.json"))).toBe(true);

            const expectedAppFile = fw === "react"
                ? "web/src/App.tsx"
                : fw === "vue"
                    ? "web/src/App.vue"
                    : "web/src/App.svelte";
            expect(existsSync(join(root, expectedAppFile))).toBe(true);
            expect(detectProjectFrontendFramework(root)).toBe(fw);

            const viteCfg = await readFile(join(root, "web/vite.config.ts"), "utf8");
            expect(viteCfg).toContain('"/api"');
            expect(viteCfg).toContain("http://127.0.0.1:3000");

            const apphost = JSON.parse(await readFile(join(root, "supacloud.apphost.json"), "utf8")) as {
                services: Array<{ name: string }>;
            };
            expect(apphost.services.map((s) => s.name)).toEqual(["api", "web"]);

            const appSource = await readFile(join(root, expectedAppFile), "utf8");
            expect(appSource.toLowerCase()).not.toContain("service_role");
            expect(appSource).toContain("SLICE_PANELS");
            expect(existsSync(join(root, "web/src/features/registry.ts"))).toBe(true);

            const authShellFile = fw === "react"
                ? "web/src/components/AuthShell.tsx"
                : fw === "vue"
                    ? "web/src/components/AuthShell.vue"
                    : "web/src/components/AuthShell.svelte";
            const authShellSource = await readFile(join(root, authShellFile), "utf8");
            expect(authShellSource).toContain("dev-persona-switcher");
            expect(authShellSource).toContain("switchDevPersona");
            expect(authShellSource).toContain("exchangeCodeForSession");
            expect(authShellSource).not.toContain("resetPasswordForEmail");
            expect(authShellSource).toContain("signInWithOAuth");

            const appFile = fw === "react" ? "web/src/App.tsx" : fw === "vue" ? "web/src/App.vue" : "web/src/App.svelte";
            const appRouterSource = await readFile(join(root, appFile), "utf8");
            expect(appRouterSource).toContain("workspace-sidebar");
            expect(appRouterSource).toContain("parseSliceHashRoute");
            expect(appRouterSource).toContain("buildSliceHashRoute");
            expect(appRouterSource).toContain("session.user.id");
            const uiPrimSource = await readFile(join(root, "web/src/lib/ui-primitives.ts"), "utf8");
            expect(uiPrimSource).toContain("#/slice/");

            const rootPkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
                workspaces?: string[];
                scripts?: Record<string, string>;
            };
            expect(rootPkg.workspaces).toEqual(["web"]);
            expect(rootPkg.scripts?.["typecheck:web"]).toBe("bun run --cwd web typecheck");
            expect(existsSync(join(root, ".mcp.json"))).toBe(true);
        }

        const backendOnly = await makeTempDir("minimal-none-");
        await initializeAppProject({ root: backendOnly, name: "api-only", template: "minimal", frontend: "none" });
        expect(existsSync(join(backendOnly, "web/package.json"))).toBe(false);
        expect(detectProjectFrontendFramework(backendOnly)).toBe("none");
        const apphostNone = JSON.parse(await readFile(join(backendOnly, "supacloud.apphost.json"), "utf8")) as {
            services: Array<{ name: string }>;
        };
        expect(apphostNone.services.map((s) => s.name)).toEqual(["api"]);
    });

    test("initializeAppProject supports fullstack with react, vue, svelte and rejects none", async () => {
        for (const fw of ["react", "vue", "svelte"] as const) {
            const root = await makeTempDir(`fullstack-${fw}-`);
            await initializeAppProject({ root, name: `fs-${fw}`, template: "fullstack", frontend: fw });

            const entry = fw === "react"
                ? "src/App.tsx"
                : fw === "vue"
                    ? "src/App.vue"
                    : "src/App.svelte";
            expect(existsSync(join(root, entry))).toBe(true);
            expect(existsSync(join(root, "supabase/migrations/20260101000000_init_tasks.sql"))).toBe(true);
            const appSource = await readFile(join(root, entry), "utf8");
            expect(appSource.toLowerCase()).not.toContain("service_role");
        }

        const invalidRoot = await makeTempDir("fullstack-none-");
        await expect(
            initializeAppProject({ root: invalidRoot, name: "bad", template: "fullstack", frontend: "none" }),
        ).rejects.toThrow("--template fullstack requires --frontend react, vue, or svelte");
    });

    test("generated starters keep TypeScript 7 strictness working across react, vue, and svelte", async () => {
        for (const template of ["minimal", "fullstack"] as const) {
            for (const fw of ["react", "vue", "svelte"] as const) {
                const root = await makeTempDir(`strict-${template}-${fw}-`);
                await initializeAppProject({ root, name: `strict-${fw}`, template, frontend: fw });
                const webDir = template === "fullstack" ? root : join(root, "web");
                const manifest = JSON.parse(await readFile(join(webDir, "package.json"), "utf8")) as {
                    devDependencies?: Record<string, string>;
                };
                // vue-tsc needs typescript/lib/tsc, which TypeScript 7 no longer ships.
                expect(manifest.devDependencies?.["typescript"]).toBe(fw === "vue" ? "~6.0.3" : "7.1.2");
                const tsconfig = JSON.parse(await readFile(join(webDir, "tsconfig.json"), "utf8")) as {
                    compilerOptions?: { types?: string[] };
                    contentMappers?: unknown;
                };
                // vite/client supplies import.meta.env and side-effect *.css module declarations.
                expect(tsconfig.compilerOptions?.types ?? []).toContain("vite/client");
                if (fw === "svelte") {
                    expect(manifest.devDependencies?.["svelte-check"]).toBe("^4.8.0");
                    expect(manifest.devDependencies?.["@sveltejs/ts-content-mapper"]).toBe("^0.2.0");
                    expect(tsconfig.contentMappers).toEqual([
                        { package: "@sveltejs/ts-content-mapper", extensions: [".svelte"] },
                    ]);
                }
                const telemetry = await readFile(join(webDir, "src/lib/preview-telemetry.ts"), "utf8");
                // Patching window.fetch must keep Bun's fetch.preconnect while staying DOM-typed.
                expect(telemetry).toContain("Object.assign(async (input: RequestInfo | URL");
                expect(telemetry).toContain("}, nativeFetch);");
                if (template === "minimal") {
                    const supabaseClient = await readFile(join(webDir, "src/lib/supabase.ts"), "utf8");
                    expect(supabaseClient).toContain("Run \\`supacloud dev\\`");
                }
                if (template === "minimal") {
                    const api = await readFile(join(webDir, "src/lib/api.ts"), "utf8");
                    expect(api).toContain("const adapterQueryClient = queryClient as unknown as QueryClientLike;");
                }
            }
        }
        const fullstackSvelte = await makeTempDir("strict-fullstack-svelte-rls-");
        await initializeAppProject({ root: fullstackSvelte, name: "strict-rls", template: "fullstack", frontend: "svelte" });
        const rlsTest = await readFile(join(fullstackSvelte, "tests/rls.test.ts"), "utf8");
        expect(rlsTest).toContain("async query<TRow = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<TRow[]>");
    });

    test("buildSliceScaffold generates matching React/Vue/Svelte slice panels using @supacloud/query subscriptions", async () => {
        for (const fw of ["react", "vue", "svelte"] as const) {
            const root = await makeTempDir(`slice-${fw}-`);
            await initializeAppProject({ root, name: `slice-${fw}`, template: "minimal", frontend: fw });
            await mkdir(join(root, "zenstack"), { recursive: true });
            await writeFile(join(root, "zenstack/schema.zmodel"), SAMPLE_ZMODEL);

            const slice = await buildSliceScaffold({
                root,
                model: "Order",
                permission: "orders:approve",
                ops: ["list", "detail", "create", "update", "delete", "approve"],
                storageBucket: "order-attachments",
            });

            const ext = fw === "react" ? "tsx" : fw;
            expect(slice.frontendPanelPath).toBe(`web/src/features/orders/OrdersPanel.${ext}`);
            const panelFile = slice.files.find((f) => f.path === slice.frontendPanelPath);
            expect(panelFile).toBeDefined();
            expect(panelFile!.content).toContain("createProcedureQuerySubscription");
            expect(panelFile!.content).toContain("createProcedureMutationController");
            expect(panelFile!.content).toContain("bindSliceRealtime");
            expect(panelFile!.content).toContain("api.orders.");
            expect(panelFile!.content).not.toContain("api.order.");
            expect(panelFile!.content).toContain("api.orders.update");
            expect(panelFile!.content).toContain("api.orders.remove");
            expect(panelFile!.content).toContain("order-attachments");
            expect(panelFile!.content).toContain("createSignedUrl");
            expect(panelFile!.content).toContain("Array.isArray");
            expect(panelFile!.content).toContain('data-testid="slice-panel"');
            expect(panelFile!.content).toContain('data-testid="slice-create-submit"');
            expect(panelFile!.content).toContain('data-testid="slice-edit-form"');
            expect(panelFile!.content).toContain('data-testid="slice-edit-input"');
            expect(panelFile!.content).toContain('data-testid="slice-edit-notes"');
            expect(panelFile!.content).toContain('data-testid="slice-edit-amount"');
            expect(panelFile!.content).toContain("interface EditFormState");
            expect(panelFile!.content).toContain('data-testid="slice-search-input"');
            expect(panelFile!.content).toContain('data-testid="slice-sort-by"');
            expect(panelFile!.content).toContain('data-testid="slice-sort-dir"');
            expect(panelFile!.content).toContain('data-testid="slice-page-prev"');
            expect(panelFile!.content).toContain('data-testid="slice-page-indicator"');
            expect(panelFile!.content).toContain('data-testid="slice-page-next"');
            expect(panelFile!.content).toContain('data-testid="slice-row-status"');
            expect(panelFile!.content).toContain('data-testid="slice-row-meta"');
            expect(panelFile!.content).toContain('data-testid="slice-detail-btn"');
            expect(panelFile!.content).toContain('data-testid="slice-detail-drawer"');
            expect(panelFile!.content).toContain('data-testid="slice-view-list"');
            expect(panelFile!.content).toContain('data-testid="slice-view-table"');
            expect(panelFile!.content).toContain('data-testid="slice-table"');
            expect(panelFile!.content).toContain('data-testid="slice-select-all"');
            expect(panelFile!.content).toContain('data-testid="slice-bulk-bar"');
            expect(panelFile!.content).toContain('data-testid="slice-confirm-dialog"');
            expect(panelFile!.content).toContain('data-testid="slice-empty-state"');
            expect(panelFile!.content).toContain("ui-primitives");
            expect(panelFile!.content).toContain("formatFieldValue");
            expect(panelFile!.content).toContain("statusBadgeClass");
            expect(panelFile!.content).toContain("validateFormValues");
            expect(panelFile!.content).toContain("applyOptimisticRows");
            expect(panelFile!.content).toContain("buildSliceHashRoute");
            expect(panelFile!.content).toContain("parseSliceHashRoute");
            expect(panelFile!.content).toContain('event.key === "Escape"');
            expect(panelFile!.content).toContain(".query.queryOptions");
            expect(panelFile!.content.toLowerCase()).not.toContain("service_role");

            const ordersModuleFile = slice.files.find((f) => f.path === slice.modulePath);
            expect(ordersModuleFile).toBeDefined();
            expect(ordersModuleFile!.content).toContain('@Get("/query"');
            expect(ordersModuleFile!.content).toContain("export const ORDERS_PORT = ORDERS;");
            const ordersContractsFile = slice.files.find((f) => f.path.endsWith("orders.contracts.ts"));
            expect(ordersContractsFile).toBeDefined();
            expect(ordersContractsFile!.content).toContain("export const OrdersListQuery = Type.Object(");

            const panelTestFile = slice.files.find((f) => f.path === "web/src/features/orders/OrdersPanel.test.ts");
            expect(panelTestFile).toBeDefined();
            expect(panelTestFile!.content).toContain("slice-search-input");

            const members = buildMembersScaffold({ root, frontend: fw });
            const membersPanel = members.files.find((f) => f.path === `web/src/features/members/MembersPanel.${ext}`);
            expect(membersPanel).toBeDefined();
            const membersPanelTest = members.files.find((f) => f.path === "web/src/features/members/MembersPanel.test.ts");
            expect(membersPanelTest).toBeDefined();
            expect(membersPanelTest!.content).toContain("members-invite-submit");
            for (const tid of [
                "members-invite-email",
                "members-invite-role",
                "members-invite-perms",
                "members-invite-submit",
                "members-error",
                "members-row",
                "members-toggle-admin",
                "members-revoke-btn",
            ]) {
                expect(membersPanel!.content).toContain(`data-testid="${tid}"`);
            }

            // Relational slice UI: outgoing FK select + incoming related drawer
            const relSlice = await buildSliceScaffold({
                root,
                model: "Order",
                permission: "orders:approve",
                ops: ["list", "create"],
                withRelations: true,
                frontend: fw,
            });
            const relPanel = relSlice.files.find((f) => f.path === relSlice.frontendPanelPath);
            expect(relPanel).toBeDefined();
            expect(relPanel!.content).not.toContain("relation-select-");

            await writeFile(join(root, "zenstack/schema.zmodel"), `${SAMPLE_ZMODEL}
model OrderItem {
  id String @id
  tenantId String @map("tenant_id")
  orderId String @map("order_id")
  order Order @relation(fields: [orderId], references: [id])
  sku String
  @@map("order_items")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
}
`);
            const parentRelSlice = await buildSliceScaffold({
                root,
                model: "Order",
                permission: "orders:approve",
                withRelations: true,
                frontend: fw,
            });
            expect(parentRelSlice.files.find((f) => f.path === parentRelSlice.frontendPanelPath)!.content).toContain("slice-related-btn");
            const childRelSlice = await buildSliceScaffold({
                root,
                model: "OrderItem",
                permission: "order_items:write",
                ops: ["list", "create"],
                frontend: fw,
            });
            expect(childRelSlice.files.find((f) => f.path === childRelSlice.frontendPanelPath)!.content).toContain("relation-select-orderId");
            expect(childRelSlice.files.find((f) => f.path === childRelSlice.modulePath)!.content).toContain('@Get("/filter"');

            const registrySource = await readFile(join(root, "web/src/features/registry.ts"), "utf8");
            const syncedOnce = syncSliceFrontendRegistry(registrySource, {
                slug: slice.slug,
                className: slice.className,
                title: slice.modelName,
                framework: fw,
            });
            expect(syncedOnce).not.toBeNull();
            expect(syncedOnce!).toContain("OrdersPanel");
            expect(syncSliceFrontendRegistry(syncedOnce!, {
                slug: slice.slug,
                className: slice.className,
                title: slice.modelName,
                framework: fw,
            })).toBeNull();
        }

        const backendRoot = await makeTempDir("slice-none-");
        await initializeAppProject({ root: backendRoot, name: "slice-none", template: "minimal", frontend: "none" });
        await mkdir(join(backendRoot, "zenstack"), { recursive: true });
        await writeFile(join(backendRoot, "zenstack/schema.zmodel"), SAMPLE_ZMODEL);
        const backendSlice = await buildSliceScaffold({
            root: backendRoot,
            model: "Order",
            permission: "orders:approve",
        });
        expect(backendSlice.frontendPanelPath).toBeUndefined();
    });

    test("syncSliceDbModulesContent appends table to supabase/db/modules.ts idempotently", () => {
        const initial = `export default {\n  name: "app",\n  owns: { tables: [] as string[] },\n};\n`;
        const once = syncSliceDbModulesContent(initial, "public", "orders");
        expect(once).toContain(`tables: ["public.orders"]`);
        expect(once).not.toContain("[] as string[]");

        const again = syncSliceDbModulesContent(once!, "public", "orders");
        expect(again).toBeNull();

        const second = syncSliceDbModulesContent(once!, "public", "invoices");
        expect(second).toContain(`tables: ["public.orders", "public.invoices"]`);
    });

    test("UI_PRIMITIVES_SOURCE dynamically resolves GENERATED_UI_CATALOG fields, badge tones, and FSM allowed next states", async () => {
        const { UI_PRIMITIVES_SOURCE } = await import("./app-frontend-templates");
        const dir = await makeTempDir("ui-primitives-eval-");
        const modPath = join(dir, "ui-primitives.ts");
        await writeFile(modPath, UI_PRIMITIVES_SOURCE, "utf8");
        const primitives = (await import(modPath)) as {
            resolveUiCatalogFields: (
                catalog: Record<string, unknown>,
                table: string,
                fallback: ReadonlyArray<{ readonly name: string; readonly label: string }>,
                opts?: { readonly surface?: "table" | "form" },
            ) => Array<{ name: string; label: string; widget?: string }>;
            resolveUiEnumBadgeClass: (
                catalog: Record<string, unknown>,
                table: string,
                field: string,
                val: unknown,
            ) => string;
            resolveUiAllowedNextStates: (
                catalog: Record<string, unknown>,
                table: string,
                field: string,
                current: string | null | undefined,
            ) => readonly string[];
        };

        const sampleCatalog = {
            orders: {
                table: "orders",
                label: "Purchase Orders",
                fields: [
                    { name: "title", label: "Order Subject", widget: "text", hiddenInTable: false },
                    { name: "internalNote", label: "Internal Secret", widget: "textarea", hiddenInTable: true },
                    {
                        name: "status",
                        label: "Workflow Status",
                        widget: "enum-badge-select",
                        enumOptions: [
                            { value: "draft", label: "Draft", badgeTone: "neutral" },
                            { value: "submitted", label: "Submitted", badgeTone: "info" },
                            { value: "approved", label: "Approved", badgeTone: "success" },
                            { value: "rejected", label: "Rejected", badgeTone: "danger" },
                        ],
                        transitions: {
                            draft: ["submitted"],
                            submitted: ["approved", "rejected"],
                        },
                    },
                ],
            },
        };

        const fallback = [
            { name: "title", label: "Title" },
            { name: "internalNote", label: "Internal Note" },
            { name: "status", label: "Status" },
        ];

        const tableFields = primitives.resolveUiCatalogFields(sampleCatalog, "orders", fallback, { surface: "table" });
        expect(tableFields.map((f) => f.name)).toEqual(["title", "status"]);
        expect(tableFields[0]?.label).toBe("Order Subject");

        const formFields = primitives.resolveUiCatalogFields(sampleCatalog, "orders", fallback, { surface: "form" });
        expect(formFields.map((f) => f.name)).toEqual(["title", "internalNote", "status"]);

        expect(primitives.resolveUiEnumBadgeClass(sampleCatalog, "orders", "status", "submitted")).toContain("text-sky-300");
        expect(primitives.resolveUiEnumBadgeClass(sampleCatalog, "orders", "status", "approved")).toContain("text-emerald-300");
        expect(primitives.resolveUiEnumBadgeClass(sampleCatalog, "orders", "status", "rejected")).toContain("text-rose-300");

        expect(primitives.resolveUiAllowedNextStates(sampleCatalog, "orders", "status", "draft")).toEqual([
            "draft",
            "submitted",
        ]);
        expect(primitives.resolveUiAllowedNextStates(sampleCatalog, "orders", "status", "submitted")).toEqual([
            "submitted",
            "approved",
            "rejected",
        ]);
        expect(primitives.resolveUiAllowedNextStates(sampleCatalog, "orders", "status", "approved")).toEqual([
            "approved",
        ]);
    });
});

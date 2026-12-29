import { createHash } from "node:crypto";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
    JSONRPCMessageSchema,
    isJSONRPCNotification,
    isJSONRPCRequest,
} from "@modelcontextprotocol/sdk/types.js";
import packageMetadata from "../../../package.json" with { type: "json" };
import { resolveLiteCommand } from "./lite-cli-command";
import { runHostedCompatPreflight } from "./hosted-compat-preflight";
import { runAppTool } from "./app-tools";
import { graduateAppProject } from "./app-graduate";
import { runAppHeal } from "./app-heal";
import { runTargetSmokeGate } from "./app-smoke";
import { FRONTEND_FRAMEWORKS, type FrontendFramework } from "./app-frontend-templates";
import {
    comparePreviewSnapshots,
    detectBlankOrCrashedScreen,
    diffPngBuffers,
    readPngDimensions,
    type PreviewSnapshotComparison,
    type PreviewSnapshotMetadata,
} from "./preview-snapshot-diff";

export const LOCAL_MCP_PROTOCOL_VERSION = "2025-06-18";
export const LOCAL_MCP_SERVER_NAME = "supacloud-local";

export interface LocalMcpToolDefinition {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
}

export interface LocalMcpToolResult {
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
}

export interface LocalMcpResourceDefinition {
    readonly uri: string;
    readonly name: string;
    readonly description: string;
    readonly mimeType: string;
}

export const LOCAL_MCP_RESOURCES: readonly LocalMcpResourceDefinition[] = [
    {
        uri: "supacloud://local/preview-errors",
        name: "Local Preview & Runtime Errors",
        description: "Live Vite overlay check, browser console/runtime errors, failed HTTP traces, and RLS diagnostics from supacloud dev.",
        mimeType: "application/json",
    },
    {
        uri: "supacloud://local/traces",
        name: "Local Request Traces",
        description: "Recent HTTP and SQL trace spans captured by SupaCloud Lite.",
        mimeType: "application/json",
    },
    {
        uri: "supacloud://local/doctor",
        name: "Project Doctor Diagnostics",
        description: "Latest offline architecture, strict-TS, RLS, migration-drift, and contract diagnostics (`app doctor`).",
        mimeType: "application/json",
    },
];

export interface ProjectMcpResourceSpec extends LocalMcpResourceDefinition {
    readonly relPath: string;
}

export const PROJECT_MCP_RESOURCES: readonly ProjectMcpResourceSpec[] = [
    {
        uri: "supacloud://project/ai-digest",
        name: "Project AI Vibecoding Digest (<4KB)",
        description: "Compact compile-time navigation map (.supacloud/ai-digest.md) of active ZModel tables, RLS policies, slices, routes, and @Command contracts.",
        mimeType: "text/markdown",
        relPath: ".supacloud/ai-digest.md",
    },
    {
        uri: "supacloud://project/ui-catalog",
        name: "Generated UI Resource & Form Catalog",
        description: "ZModel-projected UI widgets, badges, FK lookups, and FSM transitions (generated/ui-catalog.ts).",
        mimeType: "text/typescript",
        relPath: "generated/ui-catalog.ts",
    },
    {
        uri: "supacloud://project/rls-matrix",
        name: "Generated Multi-Role RLS Matrix",
        description: "Zero-mock PGlite anon/same-tenant/cross-tenant RLS isolation expectations and test runner (generated/rls-matrix.ts).",
        mimeType: "text/typescript",
        relPath: "generated/rls-matrix.ts",
    },
    {
        uri: "supacloud://project/dev-personas",
        name: "Generated Multi-Tenant Dev Personas",
        description: "Development tenant/role JWT personas and seed table inventory (generated/dev-personas.ts).",
        mimeType: "text/typescript",
        relPath: "generated/dev-personas.ts",
    },
    {
        uri: "supacloud://project/events-schema",
        name: "Generated CloudEvents 1.0 Outbox Schemas",
        description: "Transactional Outbox CloudEvents 1.0 envelopes and PII-redacted row contracts (generated/events.schema.ts).",
        mimeType: "text/typescript",
        relPath: "generated/events.schema.ts",
    },
    {
        uri: "supacloud://project/approvals",
        name: "Generated Durable Approval Definitions",
        description: "XState-compatible @supacloud/approval definitions and guard evaluators (generated/approvals.ts).",
        mimeType: "text/typescript",
        relPath: "generated/approvals.ts",
    },
    {
        uri: "supacloud://project/i18n",
        name: "Generated Bilingual i18n Catalog",
        description: "Zero-missing-key zh-CN / en-US UI & governance error catalog (generated/i18n.ts).",
        mimeType: "text/typescript",
        relPath: "generated/i18n.ts",
    },
];

export interface LocalMcpPromptArgument {
    readonly name: string;
    readonly description: string;
    readonly required?: boolean;
}

export interface LocalMcpPromptDefinition {
    readonly name: string;
    readonly description: string;
    readonly arguments: readonly LocalMcpPromptArgument[];
}

export const LOCAL_MCP_PROMPTS: readonly LocalMcpPromptDefinition[] = [
    {
        name: "evolve_zmodel_feature",
        description: "Golden-path workflow to add or evolve a ZModel domain entity, project forward SQL + RLS + FSM/Hybrid/PII triggers, scaffold a 3+1 slice, and verify on PGlite.",
        arguments: [
            { name: "model", description: "PascalCase ZModel entity name (e.g. PurchaseOrder)", required: true },
            { name: "permission", description: "Governed mutation permission (e.g. orders:write)", required: false },
        ],
    },
    {
        name: "diagnose_rls_denial",
        description: "Step-by-step zero-disable RLS debugging runbook for HTTP 401/403 or empty [] responses using impersonated JWTs and PGlite RLS matrix checks.",
        arguments: [
            { name: "table", description: "Target PostgreSQL table experiencing 403 or empty []", required: true },
            { name: "role", description: "Caller role (anon or authenticated)", required: false },
        ],
    },
    {
        name: "add_governed_command",
        description: "Workflow to add an idempotent, transactional, audited @Command mutation bound to a controller route with cache tag invalidation.",
        arguments: [
            { name: "feature", description: "Feature slice directory name under src/features/", required: true },
            { name: "command", description: "Command identifier (e.g. order.approve)", required: true },
        ],
    },
];

function renderLocalMcpPromptText(name: string, args: Readonly<Record<string, unknown>>): { description: string; text: string } | null {
    const strArg = (key: string, fallback: string): string => {
        const v = args[key];
        return typeof v === "string" && v.trim().length > 0 ? v.trim() : fallback;
    };
    switch (name) {
        case "evolve_zmodel_feature": {
            const model = strArg("model", "DomainItem");
            const perm = strArg("permission", `${model.toLowerCase()}:write`);
            return {
                description: `Evolve ZModel entity ${model} end-to-end`,
                text: [
                    `Follow the SupaCloud Vibecoding golden path to evolve model \`${model}\`:`,
                    `1. Read \`supacloud://project/ai-digest\` (or call \`app_context\`) to inspect existing models, FK relations, and permissions.`,
                    `2. Update \`zenstack/schema.zmodel\` for \`${model}\` with explicit \`@@allow\` tenant/owner rules, \`/// @ui.*\` hints, \`/// @pii.*\` tags, and optional \`@@meta("supacloud:transitions", ...)\` / \`@@meta("supacloud:hybridSearch", ...)\`.`,
                    `3. Preview and write forward additive DDL + RLS + triggers via \`app_schema_diff\` (\`write: true\`), then apply via \`db_apply_migration_and_gen_types\`.`,
                    `4. Scaffold or update the vertical slice via \`app_generate_slice\` (\`model: "${model}"\`, \`permission: "${perm}"\`).`,
                    `5. Run \`app_heal\` (\`write: true\`), \`run_rls_matrix\`, and \`app_verify\` (\`changed: true\`) — strictly typed without \`any\` or type-suppression directives, and never weaken RLS.`,
                ].join("\n"),
            };
        }
        case "diagnose_rls_denial": {
            const table = strArg("table", "items");
            const role = strArg("role", "authenticated");
            return {
                description: `Diagnose RLS 401/403 or empty [] on ${table}`,
                text: [
                    `Diagnose PostgreSQL RLS access on table \`${table}\` for role \`${role}\` without ever disabling RLS:`,
                    `1. Call \`inspect_schema\` and \`debug_recent_errors\` to inspect active \`pg_policies\`, table \`GRANT\`s, and column ACLs on \`${table}\`.`,
                    `2. Read \`supacloud://project/dev-personas\` and \`supacloud://project/rls-matrix\`, then replay the failing query with \`test_request_as_user\` across \`anon\`, same-tenant, and cross-tenant claims.`,
                    `3. If \`zenstack/schema.zmodel\` \`@@allow\` rules diverged from \`supabase/migrations/\`, run \`app_schema_diff\` or \`app_heal\` (\`write: true\`) to emit a forward policy delta migration.`,
                    `4. Confirm multi-tenant isolation passes via \`run_rls_matrix\`.`,
                ].join("\n"),
            };
        }
        case "add_governed_command": {
            const feature = strArg("feature", "orders");
            const command = strArg("command", `${feature}.execute`);
            return {
                description: `Add governed @Command ${command} in src/features/${feature}`,
                text: [
                    `Implement governed durable \`@Command\` \`${command}\` in \`src/features/${feature}\`:`,
                    `1. Read \`supacloud://project/ai-digest\` to verify existing routes, cacheTags, and ZModel schemas.`,
                    `2. Define TypeBox input/output contracts referencing \`generated/models.schema.ts\` and \`STANDARD_GOVERNANCE_ERRORS\`.`,
                    `3. Decorate the command with \`idempotency: "required"\`, \`transaction: "required"\`, explicit \`permission\`, and FSM guard assertions from \`generated/fsm.ts\` if mutating a state column.`,
                    `4. Bind the controller mutation route with \`command\` and matching \`invalidateTags\`, recompile, and verify with \`app_verify\` (\`changed: true\`).`,
                ].join("\n"),
            };
        }
        default:
            return null;
    }
}

export interface LiteCliExecInput {
    args: string[];
    cwd: string;
}

export interface LiteCliExecOutput {
    exitCode: number;
    stdout: string;
    stderr: string;
}

export interface PreviewSnapshotCapture {
    readonly ok: boolean;
    readonly title: string;
    readonly bodyTextSnippet: string;
    readonly consoleErrors: readonly string[];
    readonly pageErrors: readonly string[];
    readonly screenshotPath: string;
    readonly available?: boolean;
    readonly reason?: string;
    readonly hint?: string;
    readonly testIds?: readonly string[];
    readonly hasViteErrorOverlay?: boolean;
    readonly screenshotBytes?: number;
    readonly screenshotSha256?: string;
    readonly width?: number;
    readonly height?: number;
}

export interface LocalMcpHandlerOptions {
    projectDir: string;
    liteUrl?: string;
    fetchFn?: typeof fetch;
    runLiteCli?: (input: LiteCliExecInput) => Promise<LiteCliExecOutput>;
    runBunTest?: (input: { testFile: string; cwd: string }) => Promise<LiteCliExecOutput>;
    capturePreviewSnapshot?: (input: {
        url: string;
        screenshotPath: string;
        selector?: string;
        waitMs: number;
        fullPage: boolean;
    }) => Promise<PreviewSnapshotCapture>;
    onNotification?: (notification: Record<string, unknown>) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function assertSafeLoopbackLiteUrl(rawUrl: string): string {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:") {
        throw new Error(`Local MCP lite_url must use http:// on loopback (got ${parsed.protocol})`);
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
        throw new Error(`Local MCP lite_url must target loopback (127.0.0.1, localhost, or ::1); got ${host}`);
    }
    return `${parsed.origin}`;
}

export function resolveLocalLiteUrl(explicitUrl?: string, env: NodeJS.ProcessEnv = process.env): string {
    const candidate = explicitUrl?.trim()
        || env.SUPACLOUD_LITE_URL?.trim()
        || env.SUPACLOUD_LOCAL_URL?.trim()
        || "http://127.0.0.1:54321";
    return assertSafeLoopbackLiteUrl(candidate);
}

export function assertNoServiceRoleLeak(text: string): void {
    if (/service_role\s+key\s*:/i.test(text) || /"service_role_key"\s*:/i.test(text) || /SUPABASE_SERVICE_ROLE_KEY/i.test(text)) {
        throw new Error("Refusing to emit service_role credential in local MCP response");
    }
    for (const match of text.matchAll(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g)) {
        const payload = match[0]?.split(".")[1];
        if (!payload) continue;
        try {
            const claims = JSON.parse(
                Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
            ) as { role?: unknown };
            if (claims.role === "service_role") {
                throw new Error("Refusing to emit service_role JWT in local MCP response");
            }
        } catch (err) {
            if (err instanceof Error && err.message.includes("service_role")) throw err;
        }
    }
}

function resolveInsideProjectDir(projectDir: string, candidatePath: string): string {
    const root = resolve(projectDir);
    const target = resolve(root, candidatePath);
    const rel = relative(root, target);
    if (!rel || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) {
        throw new Error(`Path must stay inside project directory (${root}): ${candidatePath}`);
    }
    return target;
}

function formatTimestampForMigration(date = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return [
        date.getUTCFullYear(),
        pad(date.getUTCMonth() + 1),
        pad(date.getUTCDate()),
        pad(date.getUTCHours()),
        pad(date.getUTCMinutes()),
        pad(date.getUTCSeconds()),
    ].join("");
}

function sanitizeMigrationSlug(name: string): string {
    const slug = name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");
    return slug || "migration";
}

async function readLocalMigrationsAndSeed(projectDir: string): Promise<{
    migrations: Array<{ name: string; sql: string }>;
    seedSql?: string;
}> {
    const migrationsDir = join(projectDir, "supabase", "migrations");
    const migrations: Array<{ name: string; sql: string }> = [];
    let entries: string[] = [];
    try {
        entries = await readdir(migrationsDir);
    } catch {
        entries = [];
    }
    for (const entry of entries.sort()) {
        const full = join(migrationsDir, entry);
        const info = await lstat(full).catch(() => null);
        if (!info || info.isSymbolicLink()) continue;
        if (info.isFile() && entry.endsWith(".sql")) {
            const sql = await readFile(full, "utf8");
            migrations.push({ name: entry.replace(/\.sql$/, ""), sql });
        } else if (info.isDirectory() && /^\d/.test(entry)) {
            const nested = join(full, "migration.sql");
            if (existsSync(nested)) {
                const sql = await readFile(nested, "utf8");
                migrations.push({ name: entry, sql });
            }
        }
    }
    const seedPath = join(projectDir, "supabase", "seed.sql");
    const seedSql = existsSync(seedPath) ? await readFile(seedPath, "utf8") : undefined;
    return { migrations, seedSql };
}

async function defaultRunLiteCli(input: LiteCliExecInput): Promise<LiteCliExecOutput> {
    const command = [...resolveLiteCommand(input.cwd), ...input.args];
    const child = Bun.spawn(command, {
        cwd: input.cwd,
        env: { ...process.env, NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
    });
    const [stdout, stderr, exitCode] = await Promise.all([
        child.stdout ? new Response(child.stdout).text() : Promise.resolve(""),
        child.stderr ? new Response(child.stderr).text() : Promise.resolve(""),
        child.exited,
    ]);
    return { exitCode: exitCode ?? 1, stdout, stderr };
}

async function defaultRunBunTest(input: { testFile: string; cwd: string }): Promise<LiteCliExecOutput> {
    const child = Bun.spawn([process.execPath, "test", input.testFile], {
        cwd: input.cwd,
        env: { ...process.env, NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
    });
    const [stdout, stderr, exitCode] = await Promise.all([
        child.stdout ? new Response(child.stdout).text() : Promise.resolve(""),
        child.stderr ? new Response(child.stderr).text() : Promise.resolve(""),
        child.exited,
    ]);
    return { exitCode: exitCode ?? 1, stdout, stderr };
}

async function fetchJsonWithTimeout(
    fetchFn: typeof fetch,
    url: string,
    init?: RequestInit,
    timeoutMs = 5_000,
): Promise<{ ok: boolean; status: number; data: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetchFn(url, { ...init, signal: controller.signal });
        const text = await res.text();
        let data: unknown = text;
        if (text) {
            try {
                data = JSON.parse(text) as unknown;
            } catch {
                data = text;
            }
        }
        return { ok: res.ok, status: res.status, data };
    } finally {
        clearTimeout(timer);
    }
}

export const LOCAL_MCP_TOOLS: readonly LocalMcpToolDefinition[] = [
    {
        name: "project_status_and_handoff",
        description: "Get local SupaCloud Lite URL, anon key, running services status, and next commands. Never exposes service_role.",
        inputSchema: {
            type: "object",
            properties: {
                project_dir: { type: "string", description: "Optional project directory override" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "db_schema_and_rls",
        description: "Inspect live database tables, columns, foreign keys, active pg_policy definitions, and missing-RLS warnings.",
        inputSchema: {
            type: "object",
            properties: {
                schema: { type: "string", description: "PostgreSQL schema name (default: public)" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "db_apply_migration_and_gen_types",
        description: "Optionally create a new forward migration SQL file, apply pending migrations to Lite, regenerate database.types.ts, and return RLS check warnings.",
        inputSchema: {
            type: "object",
            properties: {
                sql: { type: "string", description: "Optional SQL content for a new forward migration" },
                migration_name: { type: "string", description: "Migration suffix when sql is provided (e.g. add_tasks)" },
                types_output: { type: "string", description: "Relative output path inside projectDir (default: src/lib/database.types.ts or supabase/database.types.ts)" },
                schema: { type: "string", description: "Target schema for type generation and RLS check (default: public)" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "debug_recent_errors",
        description: "Aggregate recent 4xx/5xx traces, server error logs, RLS denial/silent-empty explanations, and AppHost frontend/backend stderr.",
        inputSchema: {
            type: "object",
            properties: {
                limit: { type: "number", description: "Maximum items per section (default: 30)" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "test_request_as_user",
        description: "Execute a local HTTP request against SupaCloud Lite or your running App backend as anon or an authenticated user (sub/claims) and return status, body, spans, and RLS explanation. Refuses service_role.",
        inputSchema: {
            type: "object",
            properties: {
                path: { type: "string", description: "Relative request path (e.g. /rest/v1/..., /functions/v1/..., or app route /orders)" },
                target: { type: "string", enum: ["lite", "app"], description: "Target runtime: 'lite' (default) for Data API / Edge Functions, or 'app' for Elysia App server" },
                app_url: { type: "string", description: "Optional explicit loopback http:// URL for target='app' (otherwise auto-detected from running AppHost 'api' service)" },
                method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"], description: "HTTP method (default: GET)" },
                role: { type: "string", enum: ["anon", "authenticated"], description: "Caller role (default: anon; service_role is forbidden)" },
                user_id: { type: "string", description: "UUID sub claim when role is authenticated" },
                email: { type: "string", description: "Email claim when role is authenticated" },
                claims: { type: "object", description: "Additional non-privileged JWT claims" },
                headers: { type: "object", description: "Optional HTTP headers" },
                body: { description: "Optional JSON request body for POST/PATCH/PUT" },
            },
            required: ["path"],
            additionalProperties: false,
        },
    },
    {
        name: "run_rls_matrix",
        description: "Run an isolated rollback-transaction multi-role RLS matrix against Lite (or run a @supacloud/testing test file) and return pass/fail cell results.",
        inputSchema: {
            type: "object",
            properties: {
                schema: { type: "string", description: "Schema to inspect when auto-generating a default matrix (default: public)" },
                spec: { type: "object", description: "Optional declarative RlsMatrixSpec ({ roles, tables })" },
                test_file: { type: "string", description: "Optional relative path to a *.test.ts file using @supacloud/testing" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "preflight_hosted_compat",
        description: "Scan the workspace (migrations, RLS, extensions, functions secrets, frontend service_role leaks) for hosted preview/ship compatibility.",
        inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
        },
    },
    {
        name: "checkpoint_create",
        description: "Capture a coupled Git workspace + Lite database logical checkpoint before making risky edits.",
        inputSchema: {
            type: "object",
            properties: {
                label: { type: "string", description: "Human-readable checkpoint label" },
                turn_id: { type: "string", description: "Optional conversation/turn identifier" },
                schema: { type: "string", description: "Database schema to capture (default: public)" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "checkpoint_list",
        description: "List coupled Git code + database checkpoints for this workspace (newest first).",
        inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
        },
    },
    {
        name: "checkpoint_rollback",
        description: "Time-travel rollback: atomically restore workspace files and Lite database state to a prior checkpoint.",
        inputSchema: {
            type: "object",
            properties: {
                checkpoint_id: { type: "string", description: "Target checkpoint ID to restore" },
                create_safety_checkpoint: { type: "boolean", description: "Capture a pre-rollback checkpoint first (default: true)" },
            },
            required: ["checkpoint_id"],
            additionalProperties: false,
        },
    },
    {
        name: "app_context",
        description: "Return bounded project architecture & semantic context (modules, routes, commands, models) for LLM planning without scanning the whole repo.",
        inputSchema: {
            type: "object",
            properties: {
                target: { type: "string", description: "Optional module, provider, command, job, or controller target" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "app_generate_slice",
        description: "Generate a complete end-to-end ZModel vertical slice (TypeBox contracts, durable ModelCommand, Controller/Module, test, DDL+RLS candidate, and React/Vue/Svelte UI panel).",
        inputSchema: {
            type: "object",
            properties: {
                model: { type: "string", description: "ZModel model name from zenstack/schema.zmodel" },
                permission: { type: "string", description: "Explicit approval/write permission (required; never inferred)" },
                read_permission: { type: "string", description: "Optional read permission" },
                name: { type: "string", description: "Optional feature slug override" },
                ops: { type: "string", description: "Comma-separated operations: list,detail,create,update,delete,approve" },
                zmodel: { type: "string", description: "Project-relative ZModel path (default: zenstack/schema.zmodel)" },
                frontend: { type: "string", enum: [...FRONTEND_FRAMEWORKS], description: "Frontend panel framework override (react | vue | svelte | none)" },
                storage_bucket: { type: "string", description: "Optional private Storage bucket name with tenant/owner RLS + signed upload UI" },
                with_relations: { type: "boolean", description: "Include outgoing FK dropdowns and incoming related child rows UI" },
                dry_run: { type: "boolean", description: "Preview generated files without writing to disk" },
            },
            required: ["model", "permission"],
            additionalProperties: false,
        },
    },
    {
        name: "app_doctor",
        description: "Run offline architecture, strict-TS, RLS, migration-drift, Edge Function, and contract diagnostics with a machine-readable repair plan.",
        inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
        },
    },
    {
        name: "app_fix",
        description: "Preview or apply one diagnostic repair from `app_doctor` fixPlan by zero-based index (dry-run by default; set write=true to apply).",
        inputSchema: {
            type: "object",
            properties: {
                fix_index: { type: "number", description: "Zero-based index in `app_doctor` fixPlan (default: 0)" },
                from_doctor: { type: "string", description: "Optional relative path to saved `doctor --format json` output" },
                write: { type: "boolean", description: "Write the fix to disk (default: false preview only)" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "app_verify",
        description: "Run focused verification checks (`bun test`) on a single target module or Git-changed files instead of a full suite.",
        inputSchema: {
            type: "object",
            properties: {
                target: { type: "string", description: "Module or symbol target to verify" },
                changed: { type: "boolean", description: "Select affected files from Git diff (default: true when target omitted)" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "app_schema_diff",
        description: "Compute forward-only additive PostgreSQL DDL and RLS delta between `zenstack/schema.zmodel` and `supabase/migrations/` (never auto-drops tables or columns).",
        inputSchema: {
            type: "object",
            properties: {
                zmodel: { type: "string", description: "Project-relative ZModel path (default: zenstack/schema.zmodel)" },
                migrations_dir: { type: "string", description: "Migrations directory (default: supabase/migrations)" },
                write: { type: "boolean", description: "Write a timestamped forward migration file under supabase/migrations/ (default: false preview)" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "preview_check",
        description: "Smoke-check running loopback Vite frontend HTML/errors, Elysia API /health, Lite debug errors/traces/RLS diagnostics in one call without browser binaries.",
        inputSchema: {
            type: "object",
            properties: {
                web_url: { type: "string", description: "Optional explicit loopback http:// Vite web URL (defaults to supacloud.apphost.json web url)" },
                api_url: { type: "string", description: "Optional explicit loopback http:// API URL (defaults to supacloud.apphost.json api url)" },
                limit: { type: "number", description: "Maximum recent debug items per bucket (default: 20)" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "app_generate_tx_command",
        description: "Generate an atomic cross-model ModelCommand module (--kind tx-command) persisting 2+ ZModel entities in one database transaction.",
        inputSchema: {
            type: "object",
            properties: {
                name: { type: "string", description: "Feature/command slug (e.g. checkout)" },
                models: { type: "string", description: "Comma-separated participating ZModel names (e.g. Order,OrderItem)" },
                permission: { type: "string", description: "Explicit approval/write permission (required; never inferred)" },
                rpc: { type: "string", description: "Optional explicit durable RPC capability" },
                zmodel: { type: "string", description: "Project-relative ZModel path (default: zenstack/schema.zmodel)" },
                dry_run: { type: "boolean", description: "Preview generated files without writing to disk" },
            },
            required: ["name", "models", "permission"],
            additionalProperties: false,
        },
    },
    {
        name: "app_generate_job_slice",
        description: "Generate a full-stack background job vertical slice (--kind job-slice) with @Job worker, durable enqueue/advance/cancel commands, controller, tenant-RLS SQL, and UI panel.",
        inputSchema: {
            type: "object",
            properties: {
                name: { type: "string", description: "Job slice slug (e.g. reports)" },
                permission: { type: "string", description: "Explicit enqueue/execute permission (required; never inferred)" },
                read_permission: { type: "string", description: "Optional explicit read/list permission" },
                frontend: { type: "string", enum: [...FRONTEND_FRAMEWORKS], description: "Frontend framework override (react | vue | svelte | none)" },
                dry_run: { type: "boolean", description: "Preview generated files without writing to disk" },
            },
            required: ["name", "permission"],
            additionalProperties: false,
        },
    },
    {
        name: "app_graduate",
        description: "Prepare a local Lite / minimal project for managed PostgreSQL deployment by generating `src/delivery-host.ts`, `scripts/serve-managed.ts`, `scripts/seed-managed.ts`, optionally promoting candidates, and updating `package.json`.",
        inputSchema: {
            type: "object",
            properties: {
                target: { type: "string", enum: ["managed-pg"], description: "Graduation target (default: managed-pg)" },
                promote_candidates: { type: "boolean", description: "Promote unapplied db/migration-candidates/*.sql into supabase/migrations/ in parent-before-child FK order" },
                dry_run: { type: "boolean", description: "Preview changes without writing to disk" },
                force: { type: "boolean", description: "Overwrite existing graduation entrypoints" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "app_heal",
        description: "Run bounded multi-round self-heal across preview-ready Vibecoding, compiler, optional runtime Lite RLS/preview signals, post-heal test verification, and additive ZModel schema-diff fixes (preview by default; pass write=true to apply).",
        inputSchema: {
            type: "object",
            properties: {
                write: { type: "boolean", description: "Apply preview-ready fixes and recompile (default: false preview)" },
                max_rounds: { type: "number", description: "Maximum heal rounds (1..5, default: 3)" },
                apply_schema_diff: { type: "boolean", description: "Emit forward ZModel schema-diff migration when drift exists" },
                lite_url: { type: "string", description: "Optional SupaCloud Lite URL for live missing-RLS and preview-error probes" },
                verify_tests: { type: "boolean", description: "Run matching feature/slice unit tests after applying fixes" },
                target: { type: "string", description: "Optional file/module substring scope filter" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "hosted_smoke_check",
        description: "Run target-aware smoke checks across hosted compatibility preflight, built web/dist secret scan, live API /health + unauth fail-closed check, Auth health/token rejection, Edge Functions CORS preflight, Lite RLS coverage, and optional PostgreSQL connectivity.",
        inputSchema: {
            type: "object",
            properties: {
                api_url: { type: "string", description: "Target API base URL" },
                lite_url: { type: "string", description: "Optional SupaCloud Lite URL" },
                auth_url: { type: "string", description: "Optional GoTrue Auth base URL" },
                functions_url: { type: "string", description: "Optional Edge Functions base URL" },
                database_url: { type: "string", description: "Optional PostgreSQL connection URL (checked via Bun.SQL; credentials redacted)" },
                dist_dir: { type: "string", description: "Optional built frontend output directory (default: web/dist or dist)" },
                max_js_chunk_bytes: { type: "number", description: "Optional per-chunk JS byte budget for built dist assets" },
                oidc_client_id: { type: "string", description: "Optional OIDC client_id to verify PKCE S256 authorization-code round-trip" },
                browser_smoke: { type: "boolean", description: "Serve built dist on ephemeral loopback and run headless Playwright smoke" },
                smoke_selector: { type: "string", description: "Optional CSS selector to await during browser_smoke" },
                timeout_ms: { type: "number", description: "Per-request timeout in ms (default: 5000)" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "preview_snapshot",
        description: "Capture a headless Chrome/Playwright DOM summary, blank-screen/overlay check, console/page errors, PNG screenshot, and optional baseline regression diff under `.supacloud/preview-snapshots/` for a loopback `http://` preview URL.",
        inputSchema: {
            type: "object",
            properties: {
                url: { type: "string", description: "Loopback http:// URL to capture (defaults to supacloud.apphost.json web service url)" },
                selector: { type: "string", description: "Optional CSS selector to wait for and inspect" },
                wait_ms: { type: "number", description: "Post-load settle delay in ms (default: 400, max: 5000)" },
                full_page: { type: "boolean", description: "Capture full-page screenshot (default: false)" },
                name: { type: "string", description: "Optional snapshot filename label" },
                baseline: { type: "string", description: "Optional baseline name to compare against (.supacloud/preview-snapshots/baselines/<name>.json)" },
                save_baseline: { type: "boolean", description: "Save this snapshot metadata and PNG as the visual/DOM baseline when healthy (default: false)" },
                max_pixel_diff_ratio: { type: "number", description: "Allowed pixel difference ratio (0..1, default: 0.02 = 2%) before flagging visual regression" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "app_adopt_sql",
        description: "Offline brownfield adoption: reverse-generate `zenstack/schema.zmodel` and lossless `db/policies/<table>.sql` files from existing PostgreSQL `supabase/migrations/*.sql` files.",
        inputSchema: {
            type: "object",
            properties: {
                migrations_dir: { type: "string", description: "Migrations directory (default: supabase/migrations)" },
                zmodel: { type: "string", description: "Output ZModel path (default: zenstack/schema.zmodel)" },
                policies_dir: { type: "string", description: "Composite SQL policies directory (default: db/policies)" },
                write: { type: "boolean", description: "Write ZModel and policy files to disk (default: false preview)" },
                force: { type: "boolean", description: "Overwrite existing ZModel file when write=true (default: false)" },
            },
            additionalProperties: false,
        },
    },
    {
        name: "app_sync_manifest",
        description: "Converge `@Schedule`, `@Job`, and `supacloud.config.ts` `envSchema` required secrets into `supacloud.json` (`backend.schedules`, `backend.functions`, `secret_names`).",
        inputSchema: {
            type: "object",
            properties: {
                manifest_path: { type: "string", description: "Relative manifest path (default: supacloud.json)" },
                write: { type: "boolean", description: "Write converged supacloud.json to disk (default: false preview)" },
            },
            additionalProperties: false,
        },
    },
];

async function readConfiguredAppHostUrls(projectDir: string): Promise<{
    webUrl?: string;
    apiUrl?: string;
}> {
    const apphostPath = join(projectDir, "supacloud.apphost.json");
    if (!existsSync(apphostPath)) return {};
    let webUrl: string | undefined;
    let apiUrl: string | undefined;
    try {
        const rawAppHost = JSON.parse(await readFile(apphostPath, "utf8")) as {
            services?: Array<{ name?: unknown; url?: unknown }>;
        };
        for (const svc of rawAppHost.services ?? []) {
            if (svc?.name === "web" && typeof svc.url === "string" && svc.url.trim()) {
                webUrl = assertSafeLoopbackLiteUrl(svc.url.trim());
            }
            if (svc?.name === "api" && typeof svc.url === "string" && svc.url.trim()) {
                apiUrl = assertSafeLoopbackLiteUrl(svc.url.trim());
            }
        }
    } catch {
        // ignore invalid apphost file
    }
    return {
        ...(webUrl ? { webUrl } : {}),
        ...(apiUrl ? { apiUrl } : {}),
    };
}

const PLAYWRIGHT_SNAPSHOT_MARKER = "__SUPACLOUD_PREVIEW_SNAPSHOT__:";

const PLAYWRIGHT_SNAPSHOT_RUNNER = `
import { pathToFileURL } from "node:url";

const MARKER = ${JSON.stringify(PLAYWRIGHT_SNAPSHOT_MARKER)};
const raw = process.env.SUPACLOUD_PREVIEW_SNAPSHOT_INPUT ?? "{}";
const payload = JSON.parse(raw);

let chromium;
try {
    const mod = payload.playwrightPath
        ? await import(pathToFileURL(payload.playwrightPath).href)
        : await import("playwright-core");
    chromium = mod?.chromium;
} catch {
    chromium = null;
}

if (!chromium || typeof chromium.launch !== "function") {
    console.log(MARKER + JSON.stringify({
        available: false,
        reason: "playwright-core package is not installed in workspace",
    }));
    process.exit(0);
}

const consoleErrors = [];
const pageErrors = [];
const browser = await chromium.launch({ executablePath: payload.chromePath, headless: true });
try {
    const page = await browser.newPage();
    page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
        pageErrors.push(err instanceof Error ? err.message : String(err));
    });
    await page.goto(payload.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
    if (payload.selector) {
        await page.waitForSelector(payload.selector, { timeout: 10_000 });
    }
    if (payload.waitMs > 0) {
        await page.waitForTimeout(payload.waitMs);
    }
    const title = await page.title();
    const domSummary = await page.evaluate(() => {
        const rawText = String(document.body?.innerText ?? "");
        const seen = new Set();
        const nodes = document.querySelectorAll("[data-testid]");
        for (let i = 0; i < nodes.length && seen.size < 100; i += 1) {
            const val = nodes[i]?.getAttribute("data-testid");
            if (typeof val === "string" && val.trim()) {
                seen.add(val.trim());
            }
        }
        return {
            bodyTextSnippet: rawText.trim().slice(0, 1200),
            testIds: [...seen].sort(),
            hasViteErrorOverlay: Boolean(document.querySelector("vite-error-overlay")),
        };
    });
    await page.screenshot({ path: payload.screenshotPath, fullPage: Boolean(payload.fullPage) });
    console.log(MARKER + JSON.stringify({
        available: true,
        title,
        bodyTextSnippet: domSummary.bodyTextSnippet,
        testIds: domSummary.testIds,
        hasViteErrorOverlay: domSummary.hasViteErrorOverlay,
        consoleErrors,
        pageErrors,
    }));
} finally {
    await browser.close().catch(() => {});
}
`;

function resolvePlaywrightModulePath(): string | null {
    const candidates = [
        resolve(process.cwd(), "node_modules/playwright-core/index.mjs"),
        resolve(import.meta.dir, "../../../../..", "node_modules/playwright-core/index.mjs"),
    ];
    return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function findChromeExecutable(): string | null {
    const candidates = [
        process.env.CHROME_PATH?.trim() || "",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
    ].filter(Boolean);
    return candidates.find((p) => existsSync(p)) ?? null;
}

interface PlaywrightSubprocessPayload {
    readonly available?: boolean;
    readonly reason?: string;
    readonly title?: string;
    readonly bodyTextSnippet?: string;
    readonly testIds?: readonly string[];
    readonly hasViteErrorOverlay?: boolean;
    readonly consoleErrors?: readonly string[];
    readonly pageErrors?: readonly string[];
}

async function runPlaywrightPreviewSnapshot(input: {
    url: string;
    screenshotPath: string;
    selector?: string;
    waitMs: number;
    fullPage: boolean;
}): Promise<PreviewSnapshotCapture> {
    const chromePath = findChromeExecutable();
    if (!chromePath) {
        return {
            ok: false,
            available: false,
            title: "",
            bodyTextSnippet: "",
            consoleErrors: [],
            pageErrors: [],
            screenshotPath: input.screenshotPath,
            reason: "Chrome/Chromium binary not found (set CHROME_PATH or install Chrome)",
            hint: "Use preview_check for HTTP/DOM overlay probing when headless Chrome is unavailable.",
        };
    }

    await mkdir(dirname(input.screenshotPath), { recursive: true });
    const playwrightPath = resolvePlaywrightModulePath();
    const child = Bun.spawn([process.execPath, "-e", PLAYWRIGHT_SNAPSHOT_RUNNER], {
        env: {
            ...process.env,
            SUPACLOUD_PREVIEW_SNAPSHOT_INPUT: JSON.stringify({
                url: input.url,
                screenshotPath: input.screenshotPath,
                selector: input.selector,
                waitMs: input.waitMs,
                fullPage: input.fullPage,
                chromePath,
                playwrightPath,
            }),
        },
        stdout: "pipe",
        stderr: "pipe",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
    }, 25_000);

    try {
        const [stdoutText, stderrText, exitCode] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
        ]);
        if (timedOut) {
            throw new Error("preview_snapshot timed out after 25000ms while launching headless Chrome");
        }
        const markerLine = stdoutText
            .split("\n")
            .reverse()
            .find((line) => line.startsWith(PLAYWRIGHT_SNAPSHOT_MARKER));
        if (!markerLine) {
            throw new Error(
                `preview_snapshot runner exited with status ${exitCode}: ${stderrText.trim() || stdoutText.trim() || "no output"}`,
            );
        }
        const parsed = JSON.parse(
            markerLine.slice(PLAYWRIGHT_SNAPSHOT_MARKER.length),
        ) as PlaywrightSubprocessPayload;
        if (!parsed.available) {
            return {
                ok: false,
                available: false,
                title: "",
                bodyTextSnippet: "",
                consoleErrors: [],
                pageErrors: [],
                screenshotPath: input.screenshotPath,
                reason: parsed.reason ?? "playwright-core package is not installed in workspace",
                hint: "Use preview_check for HTTP/DOM overlay probing when headless Chrome is unavailable.",
            };
        }

        const consoleErrors = [...(parsed.consoleErrors ?? [])];
        const pageErrors = [...(parsed.pageErrors ?? [])];
        const hasViteErrorOverlay = Boolean(parsed.hasViteErrorOverlay);
        const pngBuf = new Uint8Array(await readFile(input.screenshotPath));
        const dims = readPngDimensions(pngBuf);
        const screenshotSha256 = createHash("sha256").update(pngBuf).digest("hex");
        return {
            ok: consoleErrors.length === 0 && pageErrors.length === 0 && !hasViteErrorOverlay,
            available: true,
            title: parsed.title ?? "",
            bodyTextSnippet: parsed.bodyTextSnippet ?? "",
            consoleErrors,
            pageErrors,
            screenshotPath: input.screenshotPath,
            testIds: [...(parsed.testIds ?? [])],
            hasViteErrorOverlay,
            screenshotBytes: pngBuf.byteLength,
            screenshotSha256,
            ...(dims ? { width: dims.width, height: dims.height } : {}),
        };
    } finally {
        clearTimeout(timer);
    }
}

interface LocalCheckpointRecord {
    id: string;
    label: string;
    turnId?: string;
    createdAt: string;
    gitCommitSha: string;
    gitTreeSha: string;
    dbMode: "logical_db" | "none";
    dbSnapshotPath: string | null;
    tablesCount: number;
    totalRows: number;
}

function runGitInWorkspace(
    projectDir: string,
    args: string[],
    envOverrides?: Record<string, string>,
): string {
    const proc = Bun.spawnSync(["git", "-C", projectDir, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "SupaCloud Checkpoint",
            GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "checkpoint@supacloud.local",
            GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "SupaCloud Checkpoint",
            GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "checkpoint@supacloud.local",
            ...(envOverrides ?? {}),
        },
    });
    if (proc.exitCode !== 0) {
        throw new Error(proc.stderr.toString("utf8").trim() || `git ${args.join(" ")} failed`);
    }
    return proc.stdout.toString("utf8").trim();
}

async function captureWorkspaceGitTree(
    projectDir: string,
    checkpointId: string,
    label: string,
): Promise<{ gitTreeSha: string; gitCommitSha: string }> {
    if (runGitInWorkspace(projectDir, ["rev-parse", "--is-inside-work-tree"]) !== "true") {
        throw new Error(`Checkpoint requires a Git repository at ${projectDir}`);
    }
    const tempDir = await mkdtemp(join(tmpdir(), "supacloud-mcp-git-"));
    const tempIndex = join(tempDir, "index");
    try {
        runGitInWorkspace(
            projectDir,
            ["add", "-A", "--", ".", ":!.supacloud-lite", ":!node_modules"],
            { GIT_INDEX_FILE: tempIndex },
        );
        const gitTreeSha = runGitInWorkspace(projectDir, ["write-tree"], { GIT_INDEX_FILE: tempIndex });
        const cleanLabel = label.replace(/[\r\n\0]+/g, " ").slice(0, 120);
        const gitCommitSha = runGitInWorkspace(projectDir, [
            "commit-tree",
            gitTreeSha,
            "-m",
            `supacloud-checkpoint:${checkpointId} ${cleanLabel}`,
        ]);
        runGitInWorkspace(projectDir, ["update-ref", `refs/supacloud/checkpoints/${checkpointId}`, gitCommitSha]);
        return { gitTreeSha, gitCommitSha };
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
}

async function restoreWorkspaceGitTree(projectDir: string, gitTreeSha: string): Promise<void> {
    if (!/^[0-9a-f]{40,64}$/.test(gitTreeSha)) {
        throw new Error(`Invalid gitTreeSha: ${gitTreeSha}`);
    }
    const targetFiles = new Set(
        runGitInWorkspace(projectDir, ["ls-tree", "-r", "-z", "--name-only", gitTreeSha])
            .split("\0")
            .filter(Boolean),
    );
    const currentFiles = runGitInWorkspace(projectDir, [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
    ])
        .split("\0")
        .filter(Boolean);
    for (const relPath of currentFiles) {
        if (
            relPath === ".git"
            || relPath.startsWith(".git/")
            || relPath === ".supacloud-lite"
            || relPath.startsWith(".supacloud-lite/")
            || relPath === "node_modules"
            || relPath.startsWith("node_modules/")
        ) {
            continue;
        }
        if (!targetFiles.has(relPath)) {
            await unlink(join(projectDir, relPath)).catch(() => {});
        }
    }
    const tempDir = await mkdtemp(join(tmpdir(), "supacloud-mcp-restore-"));
    const tempIndex = join(tempDir, "index");
    try {
        runGitInWorkspace(projectDir, ["read-tree", gitTreeSha], { GIT_INDEX_FILE: tempIndex });
        runGitInWorkspace(projectDir, ["checkout-index", "-a", "-f"], { GIT_INDEX_FILE: tempIndex });
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
}

async function readWorkspaceCheckpoints(projectDir: string): Promise<LocalCheckpointRecord[]> {
    const indexPath = join(projectDir, ".supacloud-lite", "checkpoints", "index.json");
    if (!existsSync(indexPath)) return [];
    const parsed = JSON.parse(await readFile(indexPath, "utf8")) as unknown;
    return Array.isArray(parsed) ? [...(parsed as LocalCheckpointRecord[])].reverse() : [];
}

async function appendWorkspaceCheckpoint(projectDir: string, record: LocalCheckpointRecord): Promise<void> {
    const dir = join(projectDir, ".supacloud-lite", "checkpoints");
    await mkdir(dir, { recursive: true });
    const indexPath = join(dir, "index.json");
    const existing = existsSync(indexPath)
        ? ((JSON.parse(await readFile(indexPath, "utf8")) as unknown) as LocalCheckpointRecord[])
        : [];
    const list = Array.isArray(existing) ? existing : [];
    list.push(record);
    await writeFile(indexPath, `${JSON.stringify(list, null, 2)}\n`, "utf8");
}

export function createLocalMcpHandler(options: LocalMcpHandlerOptions) {
    const projectDir = resolve(options.projectDir);
    const liteUrl = resolveLocalLiteUrl(options.liteUrl);
    const fetchFn = options.fetchFn ?? fetch;
    const runLiteCli = options.runLiteCli ?? defaultRunLiteCli;
    const runBunTest = options.runBunTest ?? defaultRunBunTest;

    function jsonResult(data: unknown, isError = false): LocalMcpToolResult {
        const text = JSON.stringify(data, null, 2);
        assertNoServiceRoleLeak(text);
        return {
            ...(isError ? { isError: true } : {}),
            content: [{ type: "text", text }],
        };
    }

    async function callTool(name: string, rawArgs: unknown): Promise<LocalMcpToolResult> {
        const args = isRecord(rawArgs) ? rawArgs : {};

        switch (name) {
            case "project_status_and_handoff": {
                const targetDir = typeof args.project_dir === "string" && args.project_dir.trim()
                    ? resolve(projectDir, args.project_dir.trim())
                    : projectDir;
                let running = false;
                let overview: unknown = null;
                let services: unknown[] = [];

                try {
                    const health = await fetchJsonWithTimeout(fetchFn, `${liteUrl}/health`, undefined, 1_500);
                    running = health.ok;
                    if (running) {
                        const [ov, svc] = await Promise.all([
                            fetchJsonWithTimeout(fetchFn, `${liteUrl}/_supacloud/studio/api/overview`, undefined, 1_500).catch(() => null),
                            fetchJsonWithTimeout(fetchFn, `${liteUrl}/_supacloud/studio/api/services`, undefined, 1_500).catch(() => null),
                        ]);
                        overview = ov?.ok ? ov.data : null;
                        if (svc?.ok && isRecord(svc.data) && Array.isArray(svc.data.services)) {
                            services = svc.data.services;
                        }
                    }
                } catch {
                    running = false;
                }

                let handoff: unknown = null;
                let handoffError: string | null = null;
                try {
                    const res = await runLiteCli({
                        cwd: targetDir,
                        args: ["handoff", "--project-dir", targetDir, "--api-url", liteUrl, "--json"],
                    });
                    if (res.exitCode === 0 && res.stdout.trim()) {
                        assertNoServiceRoleLeak(res.stdout);
                        handoff = JSON.parse(res.stdout.trim()) as unknown;
                    } else {
                        handoffError = res.stderr.trim() || res.stdout.trim() || `handoff exited with ${res.exitCode}`;
                    }
                } catch (err) {
                    handoffError = err instanceof Error ? err.message : String(err);
                }

                return jsonResult({
                    projectDir: targetDir,
                    liteUrl,
                    running,
                    ...(running ? { overview, services } : { startHint: `supacloud-lite start --project-dir ${targetDir}` }),
                    handoff,
                    ...(handoffError ? { handoffError } : {}),
                });
            }

            case "db_schema_and_rls": {
                const schema = typeof args.schema === "string" && args.schema.trim() ? args.schema.trim() : "public";
                const res = await fetchJsonWithTimeout(
                    fetchFn,
                    `${liteUrl}/_supacloud/debug/schema?schema=${encodeURIComponent(schema)}`,
                ).catch((err) => ({ ok: false, status: 0, data: { error: err instanceof Error ? err.message : String(err) } }));
                if (!res.ok) {
                    return jsonResult({
                        error: `Failed to inspect schema from Lite at ${liteUrl}`,
                        status: res.status,
                        details: res.data,
                        hint: `Ensure supacloud-lite is running on ${liteUrl}`,
                    }, true);
                }
                return jsonResult(res.data);
            }

            case "db_apply_migration_and_gen_types": {
                const schema = typeof args.schema === "string" && args.schema.trim() ? args.schema.trim() : "public";
                let createdMigrationPath: string | null = null;

                if (typeof args.sql === "string" && args.sql.trim()) {
                    const slug = sanitizeMigrationSlug(
                        typeof args.migration_name === "string" ? args.migration_name : "migration",
                    );
                    const fileName = `${formatTimestampForMigration()}_${slug}.sql`;
                    const relMigPath = join("supabase", "migrations", fileName);
                    const absMigPath = resolveInsideProjectDir(projectDir, relMigPath);
                    await mkdir(dirname(absMigPath), { recursive: true });
                    await writeFile(absMigPath, args.sql.endsWith("\n") ? args.sql : `${args.sql}\n`, "utf8");
                    createdMigrationPath = relMigPath.replaceAll("\\", "/");
                }

                const defaultTypesRel = existsSync(join(projectDir, "src"))
                    ? "src/lib/database.types.ts"
                    : "supabase/database.types.ts";
                const typesRel = typeof args.types_output === "string" && args.types_output.trim()
                    ? args.types_output.trim()
                    : defaultTypesRel;
                const absTypesPath = resolveInsideProjectDir(projectDir, typesRel);

                const { migrations, seedSql } = await readLocalMigrationsAndSeed(projectDir);
                let liveApplied: string[] | null = null;
                let rlsSummary: { missingRlsTables?: unknown; warnings?: unknown; tables?: unknown } | null = null;
                let typesSource: string | null = null;

                try {
                    const applyRes = await fetchJsonWithTimeout(
                        fetchFn,
                        `${liteUrl}/_supacloud/debug/apply-migrations`,
                        {
                            method: "POST",
                            headers: { "content-type": "application/json" },
                            body: JSON.stringify({ migrations, seedSql, schema }),
                        },
                        15_000,
                    );
                    if (applyRes.ok && isRecord(applyRes.data)) {
                        liveApplied = Array.isArray(applyRes.data.applied) ? applyRes.data.applied as string[] : [];
                        typesSource = typeof applyRes.data.types === "string" ? applyRes.data.types : null;
                        rlsSummary = isRecord(applyRes.data.rlsSummary) ? applyRes.data.rlsSummary : null;
                    } else if (applyRes.status >= 400) {
                        return jsonResult({
                            error: "Migration apply failed on running Lite instance",
                            createdMigrationPath,
                            details: applyRes.data,
                        }, true);
                    }
                } catch {
                    // Lite not running; fall back to offline CLI migrate + gen types
                }

                if (typesSource === null) {
                    const migRes = await runLiteCli({
                        cwd: projectDir,
                        args: ["migrate", "--project-dir", projectDir],
                    });
                    if (migRes.exitCode !== 0) {
                        return jsonResult({
                            error: "Offline supacloud-lite migrate failed",
                            createdMigrationPath,
                            stderr: migRes.stderr,
                            stdout: migRes.stdout,
                        }, true);
                    }
                    await mkdir(dirname(absTypesPath), { recursive: true });
                    const genRes = await runLiteCli({
                        cwd: projectDir,
                        args: ["gen", "types", "--project-dir", projectDir, "--output", absTypesPath],
                    });
                    if (genRes.exitCode !== 0) {
                        return jsonResult({
                            error: "Offline supacloud-lite gen types failed",
                            createdMigrationPath,
                            stderr: genRes.stderr,
                            stdout: genRes.stdout,
                        }, true);
                    }
                } else {
                    await mkdir(dirname(absTypesPath), { recursive: true });
                    await writeFile(absTypesPath, typesSource, "utf8");
                }

                const missingRlsTables = Array.isArray(rlsSummary?.missingRlsTables) ? rlsSummary.missingRlsTables : [];
                const warnings = Array.isArray(rlsSummary?.warnings) ? rlsSummary.warnings : [];
                return jsonResult({
                    createdMigrationPath,
                    appliedMigrations: liveApplied ?? migrations.map((m) => m.name),
                    typesOutputPath: relative(projectDir, absTypesPath).replaceAll("\\", "/"),
                    rlsOk: missingRlsTables.length === 0,
                    missingRlsTables,
                    warnings,
                    tablesCount: Array.isArray(rlsSummary?.tables) ? rlsSummary.tables.length : null,
                });
            }

            case "debug_recent_errors": {
                const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
                    ? Math.max(1, Math.min(200, Math.trunc(args.limit)))
                    : 30;
                const res = await fetchJsonWithTimeout(
                    fetchFn,
                    `${liteUrl}/_supacloud/debug/errors?limit=${limit}`,
                ).catch((err) => ({ ok: false, status: 0, data: { error: err instanceof Error ? err.message : String(err) } }));
                if (!res.ok) {
                    return jsonResult({
                        error: `Failed to fetch debug errors from Lite at ${liteUrl}`,
                        status: res.status,
                        details: res.data,
                    }, true);
                }
                return jsonResult(res.data);
            }

            case "test_request_as_user": {
                const path = typeof args.path === "string" ? args.path.trim() : "";
                if (!path) {
                    return jsonResult({ error: "'path' is required" }, true);
                }
                const role = typeof args.role === "string" ? args.role.trim() : "anon";
                if (role !== "anon" && role !== "authenticated") {
                    return jsonResult({
                        error: "role must be 'anon' or 'authenticated' (service_role is strictly forbidden)",
                    }, true);
                }
                const target = typeof args.target === "string" && args.target.trim() ? args.target.trim() : "lite";
                if (target !== "lite" && target !== "app") {
                    return jsonResult({ error: "target must be 'lite' or 'app'" }, true);
                }
                const appUrl = typeof args.app_url === "string" && args.app_url.trim()
                    ? assertSafeLoopbackLiteUrl(args.app_url.trim())
                    : undefined;
                const res = await fetchJsonWithTimeout(
                    fetchFn,
                    `${liteUrl}/_supacloud/debug/test-as-user`,
                    {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({
                            path,
                            target,
                            ...(appUrl ? { appUrl } : {}),
                            method: typeof args.method === "string" ? args.method : "GET",
                            role,
                            ...(typeof args.user_id === "string" ? { userId: args.user_id } : {}),
                            ...(typeof args.email === "string" ? { email: args.email } : {}),
                            ...(isRecord(args.claims) ? { claims: args.claims } : {}),
                            ...(isRecord(args.headers) ? { headers: args.headers } : {}),
                            ...(args.body !== undefined ? { body: args.body } : {}),
                        }),
                    },
                    10_000,
                ).catch((err) => ({ ok: false, status: 0, data: { error: err instanceof Error ? err.message : String(err) } }));
                if (!res.ok) {
                    return jsonResult({
                        error: "test_request_as_user failed",
                        status: res.status,
                        details: res.data,
                    }, true);
                }
                return jsonResult(res.data);
            }

            case "run_rls_matrix": {
                if (typeof args.test_file === "string" && args.test_file.trim()) {
                    const rel = args.test_file.trim();
                    const abs = resolveInsideProjectDir(projectDir, rel);
                    if (!/\.(?:test|spec)\.(?:ts|tsx|js|jsx)$/.test(abs)) {
                        return jsonResult({ error: "test_file must end with .test.ts / .spec.ts" }, true);
                    }
                    const out = await runBunTest({ testFile: relative(projectDir, abs), cwd: projectDir });
                    const combined = `${out.stdout}\n${out.stderr}`;
                    assertNoServiceRoleLeak(combined);
                    return jsonResult({
                        mode: "bun_test",
                        testFile: relative(projectDir, abs).replaceAll("\\", "/"),
                        exitCode: out.exitCode,
                        passed: out.exitCode === 0,
                        stdout: out.stdout,
                        stderr: out.stderr,
                    }, out.exitCode !== 0);
                }

                const res = await fetchJsonWithTimeout(
                    fetchFn,
                    `${liteUrl}/_supacloud/debug/rls-matrix`,
                    {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({
                            ...(typeof args.schema === "string" ? { schema: args.schema } : {}),
                            ...(isRecord(args.spec) ? { spec: args.spec } : {}),
                        }),
                    },
                    15_000,
                ).catch((err) => ({ ok: false, status: 0, data: { error: err instanceof Error ? err.message : String(err) } }));
                if (!res.ok) {
                    return jsonResult({
                        error: "run_rls_matrix failed against Lite",
                        status: res.status,
                        details: res.data,
                    }, true);
                }
                const passed = isRecord(res.data) ? res.data.passed !== false : true;
                return jsonResult({ mode: "lite_rls_matrix", ...(isRecord(res.data) ? res.data : { result: res.data }) }, !passed);
            }

            case "preflight_hosted_compat": {
                const report = await runHostedCompatPreflight({
                    projectDir,
                    liteUrl,
                    fetchFn,
                });
                return jsonResult(report, !report.ok);
            }

            case "checkpoint_create": {
                const id = `cp_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
                const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : `Checkpoint ${id}`;
                const turnId = typeof args.turn_id === "string" && args.turn_id.trim() ? args.turn_id.trim() : undefined;
                const schema = typeof args.schema === "string" && args.schema.trim() ? args.schema.trim() : "public";
                const { gitTreeSha, gitCommitSha } = await captureWorkspaceGitTree(projectDir, id, label);

                let dbSnapshotPath: string | null = null;
                let tablesCount = 0;
                let totalRows = 0;
                let dbMode: "logical_db" | "none" = "none";

                try {
                    const capRes = await fetchJsonWithTimeout(
                        fetchFn,
                        `${liteUrl}/_supacloud/debug/checkpoints/capture`,
                        {
                            method: "POST",
                            headers: { "content-type": "application/json" },
                            body: JSON.stringify({ schema }),
                        },
                        10_000,
                    );
                    if (capRes.ok && isRecord(capRes.data) && Array.isArray(capRes.data.tables)) {
                        const relPath = join(".supacloud-lite", "checkpoints", `${id}.db.json`).replaceAll("\\", "/");
                        const absPath = resolveInsideProjectDir(projectDir, relPath);
                        await mkdir(dirname(absPath), { recursive: true });
                        await writeFile(absPath, `${JSON.stringify(capRes.data, null, 2)}\n`, "utf8");
                        dbSnapshotPath = relPath;
                        dbMode = "logical_db";
                        tablesCount = capRes.data.tables.length;
                        totalRows = capRes.data.tables.reduce((sum, table) => {
                            const rows = isRecord(table) && Array.isArray(table.rows) ? table.rows.length : 0;
                            return sum + rows;
                        }, 0);
                    }
                } catch {
                    // Lite not running; Git code checkpoint still created cleanly
                }

                const record: LocalCheckpointRecord = {
                    id,
                    label,
                    ...(turnId ? { turnId } : {}),
                    createdAt: new Date().toISOString(),
                    gitCommitSha,
                    gitTreeSha,
                    dbMode,
                    dbSnapshotPath,
                    tablesCount,
                    totalRows,
                };
                await appendWorkspaceCheckpoint(projectDir, record);
                return jsonResult(record);
            }

            case "checkpoint_list": {
                const checkpoints = await readWorkspaceCheckpoints(projectDir);
                return jsonResult({ checkpoints, total: checkpoints.length });
            }

            case "checkpoint_rollback": {
                const checkpointId = typeof args.checkpoint_id === "string" ? args.checkpoint_id.trim() : "";
                if (!checkpointId) {
                    return jsonResult({ error: "'checkpoint_id' is required" }, true);
                }
                const checkpoints = await readWorkspaceCheckpoints(projectDir);
                const target = checkpoints.find((c) => c.id === checkpointId);
                if (!target) {
                    return jsonResult({ error: `Checkpoint not found: ${checkpointId}` }, true);
                }

                let safetyCheckpoint: LocalCheckpointRecord | null = null;
                if (args.create_safety_checkpoint !== false) {
                    const safetyRes = await callTool("checkpoint_create", {
                        label: `pre-rollback:${target.id}`,
                    });
                    if (!safetyRes.isError && safetyRes.content[0]?.text) {
                        safetyCheckpoint = JSON.parse(safetyRes.content[0].text) as LocalCheckpointRecord;
                    }
                }

                await restoreWorkspaceGitTree(projectDir, target.gitTreeSha);

                let restoredDb = false;
                let restoredTables = 0;
                let restoredRows = 0;
                if (target.dbSnapshotPath) {
                    const absSnap = resolveInsideProjectDir(projectDir, target.dbSnapshotPath);
                    const snapshot = JSON.parse(await readFile(absSnap, "utf8")) as unknown;
                    const restRes = await fetchJsonWithTimeout(
                        fetchFn,
                        `${liteUrl}/_supacloud/debug/checkpoints/restore`,
                        {
                            method: "POST",
                            headers: { "content-type": "application/json" },
                            body: JSON.stringify({ snapshot }),
                        },
                        15_000,
                    );
                    if (!restRes.ok) {
                        return jsonResult({
                            error: "Code files were restored, but Lite DB checkpoint restore failed",
                            details: restRes.data,
                        }, true);
                    }
                    restoredDb = true;
                    if (isRecord(restRes.data)) {
                        restoredTables = typeof restRes.data.restoredTables === "number" ? restRes.data.restoredTables : 0;
                        restoredRows = typeof restRes.data.restoredRows === "number" ? restRes.data.restoredRows : 0;
                    }
                }

                return jsonResult({
                    rolledBackTo: target,
                    safetyCheckpoint,
                    restoredFiles: true,
                    restoredDb,
                    restoredTables,
                    restoredRows,
                });
            }

            case "app_context": {
                const res = await runAppTool({
                    action: "context",
                    root: projectDir,
                    ...(typeof args.target === "string" && args.target.trim() ? { target: args.target.trim() } : {}),
                    format: "json",
                });
                const text = res.content.map((c) => c.text).join("\n");
                assertNoServiceRoleLeak(text);
                return { content: [{ type: "text", text }], ...(res.isError ? { isError: true } : {}) };
            }

            case "app_generate_slice": {
                const model = typeof args.model === "string" ? args.model.trim() : "";
                const permission = typeof args.permission === "string" ? args.permission.trim() : "";
                if (!model || !permission) {
                    return jsonResult({ error: "'model' and 'permission' are required" }, true);
                }
                const rawFrontend = typeof args.frontend === "string" ? args.frontend.trim() : undefined;
                if (rawFrontend !== undefined && !(FRONTEND_FRAMEWORKS as readonly string[]).includes(rawFrontend)) {
                    return jsonResult({ error: `Invalid frontend framework: ${rawFrontend}` }, true);
                }
                const res = await runAppTool({
                    action: "generate",
                    kind: "slice",
                    root: projectDir,
                    model,
                    permission,
                    ...(typeof args.name === "string" && args.name.trim() ? { name: args.name.trim() } : {}),
                    ...(typeof args.read_permission === "string" && args.read_permission.trim() ? { read_permission: args.read_permission.trim() } : {}),
                    ...(typeof args.ops === "string" && args.ops.trim() ? { ops: args.ops.trim() } : {}),
                    ...(typeof args.zmodel === "string" && args.zmodel.trim() ? { zmodel: args.zmodel.trim() } : {}),
                    ...(rawFrontend ? { frontend: rawFrontend as FrontendFramework } : {}),
                    ...(typeof args.storage_bucket === "string" && args.storage_bucket.trim() ? { storage_bucket: args.storage_bucket.trim() } : {}),
                    ...(args.with_relations === true ? { with_relations: true } : {}),
                    ...(args.dry_run === true ? { dry_run: true } : {}),
                    format: "json",
                });
                const text = res.content.map((c) => c.text).join("\n");
                assertNoServiceRoleLeak(text);
                return { content: [{ type: "text", text }], ...(res.isError ? { isError: true } : {}) };
            }

            case "app_doctor": {
                const res = await runAppTool({
                    action: "doctor",
                    root: projectDir,
                    format: "json",
                });
                const text = res.content.map((c) => c.text).join("\n");
                assertNoServiceRoleLeak(text);
                return { content: [{ type: "text", text }], ...(res.isError ? { isError: true } : {}) };
            }

            case "app_fix": {
                const fixIndex = typeof args.fix_index === "number" && Number.isInteger(args.fix_index) && args.fix_index >= 0
                    ? args.fix_index
                    : 0;
                const writeFlag = args.write === true;
                let fromDoctor = typeof args.from_doctor === "string" && args.from_doctor.trim()
                    ? args.from_doctor.trim()
                    : undefined;
                let tmpRelPath: string | undefined;
                try {
                    if (!fromDoctor) {
                        const docRes = await runAppTool({ action: "doctor", root: projectDir, format: "json" });
                        const docText = docRes.content.map((c) => c.text).join("\n");
                        const tmpRel = `.supacloud-lite/tmp-doctor-${crypto.randomUUID()}.json`;
                        const tmpAbs = resolveInsideProjectDir(projectDir, tmpRel);
                        await mkdir(dirname(tmpAbs), { recursive: true });
                        await writeFile(tmpAbs, docText, "utf8");
                        fromDoctor = tmpRel;
                        tmpRelPath = tmpAbs;
                    }
                    const res = await runAppTool({
                        action: "fix",
                        root: projectDir,
                        from_doctor: fromDoctor,
                        fix_index: fixIndex,
                        write: writeFlag,
                        format: "json",
                    });
                    const text = res.content.map((c) => c.text).join("\n");
                    assertNoServiceRoleLeak(text);
                    return { content: [{ type: "text", text }], ...(res.isError ? { isError: true } : {}) };
                } finally {
                    if (tmpRelPath) {
                        await unlink(tmpRelPath).catch(() => {});
                    }
                }
            }

            case "app_verify": {
                const target = typeof args.target === "string" && args.target.trim() ? args.target.trim() : undefined;
                const changed = target === undefined ? args.changed !== false : args.changed === true;
                const res = await runAppTool({
                    action: "verify",
                    root: projectDir,
                    ...(target ? { target } : {}),
                    changed,
                    format: "json",
                });
                const text = res.content.map((c) => c.text).join("\n");
                assertNoServiceRoleLeak(text);
                return { content: [{ type: "text", text }], ...(res.isError ? { isError: true } : {}) };
            }

            case "app_schema_diff": {
                const res = await runAppTool({
                    action: "schema-diff",
                    root: projectDir,
                    ...(typeof args.zmodel === "string" && args.zmodel.trim() ? { zmodel: args.zmodel.trim() } : {}),
                    ...(typeof args.migrations_dir === "string" && args.migrations_dir.trim() ? { migrations_dir: args.migrations_dir.trim() } : {}),
                    write: args.write === true,
                    format: "json",
                });
                const text = res.content.map((c) => c.text).join("\n");
                assertNoServiceRoleLeak(text);
                return { content: [{ type: "text", text }], ...(res.isError ? { isError: true } : {}) };
            }

            case "app_adopt_sql": {
                const res = await runAppTool({
                    action: "adopt-sql",
                    root: projectDir,
                    ...(typeof args.migrations_dir === "string" && args.migrations_dir.trim() ? { migrations_dir: args.migrations_dir.trim() } : {}),
                    ...(typeof args.zmodel === "string" && args.zmodel.trim() ? { zmodel: args.zmodel.trim() } : {}),
                    ...(typeof args.policies_dir === "string" && args.policies_dir.trim() ? { policies_dir: args.policies_dir.trim() } : {}),
                    write: args.write === true,
                    force: args.force === true,
                    format: "json",
                });
                const text = res.content.map((c) => c.text).join("\n");
                assertNoServiceRoleLeak(text);
                return { content: [{ type: "text", text }], ...(res.isError ? { isError: true } : {}) };
            }

            case "app_sync_manifest": {
                const res = await runAppTool({
                    action: "sync-manifest",
                    root: projectDir,
                    ...(typeof args.manifest_path === "string" && args.manifest_path.trim() ? { manifest_path: args.manifest_path.trim() } : {}),
                    write: args.write === true,
                    format: "json",
                });
                const text = res.content.map((c) => c.text).join("\n");
                assertNoServiceRoleLeak(text);
                return { content: [{ type: "text", text }], ...(res.isError ? { isError: true } : {}) };
            }

            case "preview_check": {
                const limit = typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0
                    ? Math.min(Math.floor(args.limit), 100)
                    : 20;
                const configured = await readConfiguredAppHostUrls(projectDir);
                const webUrl = typeof args.web_url === "string" && args.web_url.trim()
                    ? assertSafeLoopbackLiteUrl(args.web_url.trim())
                    : configured.webUrl;
                const apiUrl = typeof args.api_url === "string" && args.api_url.trim()
                    ? assertSafeLoopbackLiteUrl(args.api_url.trim())
                    : configured.apiUrl;

                const debugRes = await fetchJsonWithTimeout(
                    fetchFn,
                    `${liteUrl}/_supacloud/debug/errors?limit=${limit}`,
                    { method: "GET" },
                    5_000,
                ).catch((err) => ({ ok: false, status: 0, data: { error: err instanceof Error ? err.message : String(err) } }));
                const debugData = isRecord(debugRes.data) ? debugRes.data : {};
                const previewErrors = Array.isArray(debugData.previewErrors) ? debugData.previewErrors : [];
                const failedTraces = Array.isArray(debugData.failedTraces) ? debugData.failedTraces : [];
                const rlsDiagnostics = Array.isArray(debugData.rlsDiagnostics) ? debugData.rlsDiagnostics : [];
                const appHostServices = Array.isArray(debugData.appHostServices) ? debugData.appHostServices : [];

                const probeText = async (targetUrl: string): Promise<{ ok: boolean; status: number; body: string; error?: string }> => {
                    const controller = new AbortController();
                    const timer = setTimeout(() => controller.abort(), 5_000);
                    try {
                        const resp = await fetchFn(targetUrl, { method: "GET", signal: controller.signal });
                        const body = await resp.text();
                        return { ok: resp.ok, status: resp.status, body };
                    } catch (err) {
                        return { ok: false, status: 0, body: "", error: err instanceof Error ? err.message : String(err) };
                    } finally {
                        clearTimeout(timer);
                    }
                };

                let webReport: Record<string, unknown> | undefined;
                if (webUrl) {
                    const webProbe = await probeText(`${webUrl}/`);
                    const hasViteOverlay = /vite-error-overlay|\[plugin:vite|Internal server error|Failed to resolve import/i.test(webProbe.body);
                    const hasRootMount = /<div\s+id=["']root["']|<script\s+type=["']module["']/i.test(webProbe.body);
                    webReport = {
                        url: webUrl,
                        reachable: webProbe.status > 0,
                        status: webProbe.status,
                        hasViteErrorOverlay: hasViteOverlay,
                        hasRootMount,
                        ok: webProbe.ok && !hasViteOverlay,
                        ...(webProbe.error ? { error: webProbe.error } : {}),
                    };
                }

                let apiReport: Record<string, unknown> | undefined;
                if (apiUrl) {
                    const apiProbe = await probeText(`${apiUrl}/health`);
                    apiReport = {
                        url: `${apiUrl}/health`,
                        reachable: apiProbe.status > 0,
                        status: apiProbe.status,
                        ok: apiProbe.ok,
                        ...(apiProbe.error ? { error: apiProbe.error } : {}),
                    };
                }

                const hints: string[] = [];
                if (!debugRes.ok) hints.push("Start `supacloud dev` to inspect live Lite traces and preview errors.");
                if (previewErrors.length > 0) hints.push("Inspect previewErrors from the browser telemetry bridge and fix runtime exceptions.");
                if (failedTraces.length > 0) hints.push("Inspect failedTraces / app_doctor for HTTP 4xx/5xx API failures.");
                if (webReport && webReport.ok !== true) hints.push("Check `dev:web` Vite logs or build errors in web/.");
                if (apiReport && apiReport.ok !== true) hints.push("Check `bun run dev` or `app_doctor` for API server health.");

                const overallOk = (webReport ? webReport.ok === true : true)
                    && (apiReport ? apiReport.ok === true : true)
                    && previewErrors.length === 0;
                const payload = {
                    ok: overallOk,
                    liteReachable: debugRes.ok,
                    ...(webReport ? { web: webReport } : {}),
                    ...(apiReport ? { api: apiReport } : {}),
                    previewErrorCount: previewErrors.length,
                    failedTraceCount: failedTraces.length,
                    rlsDiagnosticCount: rlsDiagnostics.length,
                    previewErrors,
                    failedTraces,
                    rlsDiagnostics,
                    appHostServices,
                    hints,
                };
                assertNoServiceRoleLeak(JSON.stringify(payload));
                return jsonResult(payload, !overallOk);
            }

            case "app_generate_tx_command": {
                const slugName = typeof args.name === "string" ? args.name.trim() : "";
                const models = typeof args.models === "string" ? args.models.trim() : "";
                const permission = typeof args.permission === "string" ? args.permission.trim() : "";
                if (!slugName || !models || !permission) {
                    return jsonResult({ error: "'name', 'models', and 'permission' are required" }, true);
                }
                const res = await runAppTool({
                    action: "generate",
                    kind: "tx-command",
                    root: projectDir,
                    name: slugName,
                    models,
                    permission,
                    ...(typeof args.rpc === "string" && args.rpc.trim() ? { rpc: args.rpc.trim() } : {}),
                    ...(typeof args.zmodel === "string" && args.zmodel.trim() ? { zmodel: args.zmodel.trim() } : {}),
                    ...(args.dry_run === true ? { dry_run: true } : {}),
                    format: "json",
                });
                const text = res.content.map((c) => c.text).join("\n");
                assertNoServiceRoleLeak(text);
                return { content: [{ type: "text", text }], ...(res.isError ? { isError: true } : {}) };
            }

            case "app_generate_job_slice": {
                const slugName = typeof args.name === "string" ? args.name.trim() : "";
                const permission = typeof args.permission === "string" ? args.permission.trim() : "";
                if (!slugName || !permission) {
                    return jsonResult({ error: "'name' and 'permission' are required" }, true);
                }
                const frontendRaw = typeof args.frontend === "string" ? args.frontend.trim() : undefined;
                if (frontendRaw && !(FRONTEND_FRAMEWORKS as readonly string[]).includes(frontendRaw)) {
                    return jsonResult({ error: `Invalid frontend '${frontendRaw}'` }, true);
                }
                const res = await runAppTool({
                    action: "generate",
                    kind: "job-slice",
                    root: projectDir,
                    name: slugName,
                    permission,
                    ...(typeof args.read_permission === "string" && args.read_permission.trim() ? { read_permission: args.read_permission.trim() } : {}),
                    ...(frontendRaw ? { frontend: frontendRaw as FrontendFramework } : {}),
                    ...(args.dry_run === true ? { dry_run: true } : {}),
                    format: "json",
                });
                const text = res.content.map((c) => c.text).join("\n");
                assertNoServiceRoleLeak(text);
                return { content: [{ type: "text", text }], ...(res.isError ? { isError: true } : {}) };
            }

            case "app_graduate": {
                const target = typeof args.target === "string" && args.target.trim() ? args.target.trim() : "managed-pg";
                const result = await graduateAppProject({
                    root: projectDir,
                    target,
                    dryRun: args.dry_run === true,
                    force: args.force === true,
                    promoteCandidates: args.promote_candidates === true,
                });
                const text = JSON.stringify(result, null, 2);
                assertNoServiceRoleLeak(text);
                return { content: [{ type: "text", text }] };
            }

            case "app_heal": {
                const result = await runAppHeal({
                    root: projectDir,
                    write: args.write === true,
                    ...(typeof args.max_rounds === "number" ? { maxRounds: args.max_rounds } : {}),
                    ...(typeof args.apply_schema_diff === "boolean" ? { applySchemaDiff: args.apply_schema_diff } : {}),
                    ...(typeof args.lite_url === "string" && args.lite_url.trim() ? { liteUrl: args.lite_url.trim() } : {}),
                    ...(typeof args.verify_tests === "boolean" ? { verifyTests: args.verify_tests } : {}),
                    ...(typeof args.target === "string" && args.target.trim() ? { target: args.target.trim() } : {}),
                    fetchFn,
                });
                const text = JSON.stringify(result, null, 2);
                assertNoServiceRoleLeak(text);
                return { content: [{ type: "text", text }], ...(!result.ok ? { isError: true } : {}) };
            }

            case "hosted_smoke_check": {
                const configured = await readConfiguredAppHostUrls(projectDir);
                const result = await runTargetSmokeGate({
                    root: projectDir,
                    ...(typeof args.api_url === "string" && args.api_url.trim()
                        ? { apiUrl: args.api_url.trim() }
                        : configured.apiUrl
                            ? { apiUrl: configured.apiUrl }
                            : {}),
                    ...(typeof args.lite_url === "string" && args.lite_url.trim() ? { liteUrl: args.lite_url.trim() } : {}),
                    ...(typeof args.auth_url === "string" && args.auth_url.trim() ? { authUrl: args.auth_url.trim() } : {}),
                    ...(typeof args.functions_url === "string" && args.functions_url.trim() ? { functionsUrl: args.functions_url.trim() } : {}),
                    ...(typeof args.database_url === "string" && args.database_url.trim() ? { databaseUrl: args.database_url.trim() } : {}),
                    ...(typeof args.dist_dir === "string" && args.dist_dir.trim() ? { distDir: args.dist_dir.trim() } : {}),
                    ...(typeof args.max_js_chunk_bytes === "number" ? { maxJsChunkBytes: args.max_js_chunk_bytes } : {}),
                    ...(typeof args.oidc_client_id === "string" && args.oidc_client_id.trim() ? { oidcClientId: args.oidc_client_id.trim() } : {}),
                    ...(typeof args.browser_smoke === "boolean" ? { browserSmoke: args.browser_smoke } : {}),
                    ...(typeof args.smoke_selector === "string" && args.smoke_selector.trim() ? { smokeSelector: args.smoke_selector.trim() } : {}),
                    ...(typeof args.timeout_ms === "number" ? { timeoutMs: args.timeout_ms } : {}),
                    fetchFn,
                });
                const text = JSON.stringify(result, null, 2);
                assertNoServiceRoleLeak(text);
                return { content: [{ type: "text", text }], ...(!result.ok ? { isError: true } : {}) };
            }

            case "preview_snapshot": {
                const configured = await readConfiguredAppHostUrls(projectDir);
                const rawUrl = typeof args.url === "string" && args.url.trim()
                    ? args.url.trim()
                    : configured.webUrl;
                if (!rawUrl) {
                    return jsonResult({
                        ok: false,
                        error: "preview_snapshot requires 'url' or a configured loopback web service in supacloud.apphost.json",
                    }, true);
                }
                const targetUrl = assertSafeLoopbackLiteUrl(rawUrl);
                const labelRaw = typeof args.name === "string" && args.name.trim() ? args.name.trim() : "snapshot";
                const safeLabel = labelRaw.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "snapshot";
                const stamp = new Date().toISOString().replace(/[:.]/g, "-");
                const relSnapshotPath = `.supacloud/preview-snapshots/${safeLabel}-${stamp}.png`;
                const absSnapshotPath = resolveInsideProjectDir(projectDir, relSnapshotPath);
                const waitMs = typeof args.wait_ms === "number" && Number.isFinite(args.wait_ms)
                    ? Math.min(5_000, Math.max(0, Math.trunc(args.wait_ms)))
                    : 400;
                const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
                const fullPage = args.full_page === true;
                const captureFn = options.capturePreviewSnapshot ?? runPlaywrightPreviewSnapshot;
                const capture = await captureFn({
                    url: targetUrl,
                    screenshotPath: absSnapshotPath,
                    ...(selector ? { selector } : {}),
                    waitMs,
                    fullPage,
                });

                let screenshotBytes = capture.screenshotBytes ?? 0;
                let screenshotSha256 = capture.screenshotSha256 ?? "";
                let width = capture.width;
                let height = capture.height;
                let currentPngBuf: Uint8Array | null = null;
                if (capture.screenshotPath && existsSync(capture.screenshotPath)) {
                    currentPngBuf = new Uint8Array(await readFile(capture.screenshotPath));
                    screenshotBytes = screenshotBytes || currentPngBuf.byteLength;
                    screenshotSha256 = screenshotSha256 || createHash("sha256").update(currentPngBuf).digest("hex");
                    if (width === undefined || height === undefined) {
                        const dims = readPngDimensions(currentPngBuf);
                        if (dims) {
                            width = width ?? dims.width;
                            height = height ?? dims.height;
                        }
                    }
                }

                const testIds = [...(capture.testIds ?? [])];
                const hasViteErrorOverlay = capture.hasViteErrorOverlay === true;
                const screenHealth = detectBlankOrCrashedScreen({
                    bodyTextSnippet: capture.bodyTextSnippet,
                    testIds,
                    consoleErrors: capture.consoleErrors,
                    pageErrors: capture.pageErrors,
                    hasViteErrorOverlay,
                    ...(width !== undefined ? { width } : {}),
                });

                const rawBaseline = typeof args.baseline === "string" && args.baseline.trim() ? args.baseline.trim() : undefined;
                const safeBaselineName = (rawBaseline ?? safeLabel)
                    .replace(/[^a-zA-Z0-9_-]+/g, "-")
                    .replace(/^-+|-+$/g, "")
                    .slice(0, 48) || "snapshot";
                const relBaselinePath = `.supacloud/preview-snapshots/baselines/${safeBaselineName}.json`;
                const relBaselinePngPath = `.supacloud/preview-snapshots/baselines/${safeBaselineName}.png`;
                const absBaselinePath = resolveInsideProjectDir(projectDir, relBaselinePath);
                const absBaselinePngPath = resolveInsideProjectDir(projectDir, relBaselinePngPath);

                const saveBaseline = args.save_baseline === true;
                const canSaveBaselinePng = saveBaseline && capture.ok && !screenHealth.isBlank && !screenHealth.isCrashed && currentPngBuf !== null;

                const metadata: PreviewSnapshotMetadata = {
                    name: safeLabel,
                    capturedAt: new Date().toISOString(),
                    title: capture.title,
                    bodyTextLength: capture.bodyTextSnippet.trim().length,
                    testIds,
                    consoleErrorCount: capture.consoleErrors.length,
                    pageErrorCount: capture.pageErrors.length,
                    hasViteErrorOverlay,
                    screenshotBytes,
                    screenshotSha256,
                    ...(width !== undefined ? { width } : {}),
                    ...(height !== undefined ? { height } : {}),
                    ...(canSaveBaselinePng ? { baselinePngPath: relBaselinePngPath } : {}),
                };

                const maxPixelDiffRatio = typeof args.max_pixel_diff_ratio === "number" && Number.isFinite(args.max_pixel_diff_ratio)
                    ? Math.min(1, Math.max(0, args.max_pixel_diff_ratio))
                    : 0.02;

                let savedBaselinePath: string | undefined;
                let comparison: PreviewSnapshotComparison | undefined;

                if (saveBaseline && capture.ok && !screenHealth.isBlank && !screenHealth.isCrashed) {
                    await mkdir(dirname(absBaselinePath), { recursive: true });
                    if (currentPngBuf !== null) {
                        await writeFile(absBaselinePngPath, currentPngBuf);
                    }
                    await writeFile(absBaselinePath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
                    savedBaselinePath = relBaselinePath;
                } else if (rawBaseline || existsSync(absBaselinePath)) {
                    if (existsSync(absBaselinePath)) {
                        const baselineMeta = JSON.parse(await readFile(absBaselinePath, "utf8")) as PreviewSnapshotMetadata;
                        const candidateRelPng = baselineMeta.baselinePngPath ?? relBaselinePngPath;
                        const absCandidatePng = resolveInsideProjectDir(projectDir, candidateRelPng);
                        let pixelDiffArg: Parameters<typeof comparePreviewSnapshots>[3];
                        if (currentPngBuf !== null && existsSync(absCandidatePng)) {
                            const baselinePngBuf = new Uint8Array(await readFile(absCandidatePng));
                            const diffResult = diffPngBuffers(baselinePngBuf, currentPngBuf, { maxDiffRatio: maxPixelDiffRatio });
                            let relDiffPath: string | undefined;
                            if (diffResult.diffPng) {
                                relDiffPath = `.supacloud/preview-snapshots/diffs/${safeLabel}-${stamp}-diff.png`;
                                const absDiffPath = resolveInsideProjectDir(projectDir, relDiffPath);
                                await mkdir(dirname(absDiffPath), { recursive: true });
                                await writeFile(absDiffPath, diffResult.diffPng);
                            }
                            pixelDiffArg = {
                                result: diffResult,
                                maxPixelDiffRatio,
                                ...(relDiffPath ? { diffImagePath: relDiffPath } : {}),
                            };
                        }
                        comparison = comparePreviewSnapshots(baselineMeta, metadata, relBaselinePath, pixelDiffArg);
                    } else {
                        comparison = {
                            baselineFound: false,
                            baselinePath: relBaselinePath,
                            regressed: false,
                            pixelHashChanged: false,
                            missingTestIds: [],
                            addedTestIds: [],
                            newErrorCountDelta: 0,
                            bodyTextLengthRatio: 1,
                            reasons: [`Baseline file not found: ${relBaselinePath}`],
                        };
                    }
                }

                const overallOk = capture.ok
                    && !screenHealth.isBlank
                    && !screenHealth.isCrashed
                    && !(comparison?.regressed === true);
                const payload = {
                    ...capture,
                    ok: overallOk,
                    url: targetUrl,
                    relativeScreenshotPath: relative(resolve(projectDir), capture.screenshotPath).replaceAll("\\", "/"),
                    metadata,
                    screenHealth,
                    ...(savedBaselinePath ? { savedBaselinePath } : {}),
                    ...(comparison ? { comparison } : {}),
                };
                assertNoServiceRoleLeak(JSON.stringify(payload));
                return jsonResult(payload, !overallOk);
            }

            default:
                throw new Error(`Unknown tool: ${name}`);
        }
    }

    const subscribedResourceSnapshots = new Map<string, string>();
    const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const doctorWatchers: FSWatcher[] = [];
    let sseController: AbortController | null = null;
    let disposed = false;

    const RUNTIME_EVENT_URIS = new Set([
        "supacloud://local/preview-errors",
        "supacloud://local/traces",
    ]);

    function stopDoctorWatchers(): void {
        while (doctorWatchers.length > 0) {
            const w = doctorWatchers.pop();
            try {
                w?.close();
            } catch {
                // ignore watcher close errors
            }
        }
    }

    function stopRuntimeEventsStream(): void {
        if (sseController) {
            try {
                sseController.abort();
            } catch {
                // ignore abort errors
            }
            sseController = null;
        }
    }

    function clearDebounceTimers(): void {
        for (const timer of debounceTimers.values()) {
            clearTimeout(timer);
        }
        debounceTimers.clear();
    }

    async function notifyResourceIfChanged(uri: string): Promise<boolean> {
        if (disposed || !subscribedResourceSnapshots.has(uri)) return false;
        const previous = subscribedResourceSnapshots.get(uri);
        const current = await readResourcePayload(uri);
        if (disposed || !subscribedResourceSnapshots.has(uri)) return false;
        if (current !== previous) {
            subscribedResourceSnapshots.set(uri, current);
            options.onNotification?.({
                jsonrpc: "2.0",
                method: "notifications/resources/updated",
                params: { uri },
            });
            return true;
        }
        return false;
    }

    function scheduleResourceRefresh(uri: string, delayMs = 40): void {
        if (disposed || !subscribedResourceSnapshots.has(uri)) return;
        const existing = debounceTimers.get(uri);
        if (existing) clearTimeout(existing);
        const timer = setTimeout(() => {
            debounceTimers.delete(uri);
            void notifyResourceIfChanged(uri).catch(() => {});
        }, delayMs);
        timer.unref?.();
        debounceTimers.set(uri, timer);
    }

    function ensureRuntimeEventsStream(): void {
        if (disposed || sseController) return;
        const hasRuntimeSub = [...RUNTIME_EVENT_URIS].some((uri) => subscribedResourceSnapshots.has(uri));
        if (!hasRuntimeSub) return;

        const controller = new AbortController();
        sseController = controller;
        void (async () => {
            let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
            try {
                const res = await fetchFn(`${liteUrl}/_supacloud/debug/events`, {
                    headers: { accept: "text/event-stream" },
                    signal: controller.signal,
                });
                if (!res.ok || !res.body) return;
                reader = res.body.getReader();
                const decoder = new TextDecoder();
                let buffer = "";
                while (!disposed && !controller.signal.aborted) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    buffer += decoder.decode(value, { stream: true });
                    let newlineIdx = buffer.indexOf("\n");
                    while (newlineIdx >= 0) {
                        const rawLine = buffer.slice(0, newlineIdx).trim();
                        buffer = buffer.slice(newlineIdx + 1);
                        if (rawLine.startsWith("data:")) {
                            const jsonText = rawLine.slice(5).trim();
                            try {
                                const parsed = JSON.parse(jsonText) as { uri?: unknown };
                                const targetUri = typeof parsed.uri === "string" ? parsed.uri : undefined;
                                if (targetUri && subscribedResourceSnapshots.has(targetUri)) {
                                    scheduleResourceRefresh(targetUri, 30);
                                }
                            } catch {
                                // ignore malformed SSE data lines
                            }
                        }
                        newlineIdx = buffer.indexOf("\n");
                    }
                }
            } catch {
                // fallback polling remains active if SSE stream closes or is unavailable
            } finally {
                if (reader) {
                    await reader.cancel().catch(() => {});
                }
                if (sseController === controller) {
                    sseController = null;
                }
            }
        })();
    }

    const FILE_WATCHED_URIS = new Set<string>([
        "supacloud://local/doctor",
        ...PROJECT_MCP_RESOURCES.map((r) => r.uri),
    ]);

    function hasAnyFileWatchedSubscription(): boolean {
        return [...FILE_WATCHED_URIS].some((u) => subscribedResourceSnapshots.has(u));
    }

    function refreshSubscribedFileWatchedResources(): void {
        for (const uri of FILE_WATCHED_URIS) {
            if (subscribedResourceSnapshots.has(uri)) {
                scheduleResourceRefresh(uri, 50);
            }
        }
    }

    function ensureDoctorWatchers(): void {
        if (disposed || doctorWatchers.length > 0 || !hasAnyFileWatchedSubscription()) {
            return;
        }
        const candidates = ["src", "zenstack", "web/src", "generated", ".supacloud"]
            .map((rel) => join(projectDir, rel))
            .filter((dir) => existsSync(dir));
        const targets = candidates.length > 0 ? candidates : [projectDir];
        for (const targetDir of targets) {
            try {
                const watcher = watch(targetDir, { recursive: true }, (_eventType, filename) => {
                    const rel = typeof filename === "string" ? filename : "";
                    if (rel.includes("node_modules") || rel.includes(".git")) return;
                    refreshSubscribedFileWatchedResources();
                });
                watcher.unref?.();
                doctorWatchers.push(watcher);
            } catch {
                try {
                    const shallow = watch(targetDir, {}, () => {
                        refreshSubscribedFileWatchedResources();
                    });
                    shallow.unref?.();
                    doctorWatchers.push(shallow);
                } catch {
                    // ignore environments where fs.watch cannot attach
                }
            }
        }
    }

    function dispose(): void {
        disposed = true;
        clearDebounceTimers();
        stopRuntimeEventsStream();
        stopDoctorWatchers();
        subscribedResourceSnapshots.clear();
    }

    function listAvailableMcpResources(): readonly LocalMcpResourceDefinition[] {
        const dynamic = PROJECT_MCP_RESOURCES
            .filter((spec) => existsSync(join(projectDir, spec.relPath)))
            .map(({ relPath: _relPath, ...def }) => def);
        return [...LOCAL_MCP_RESOURCES, ...dynamic];
    }

    function resolveKnownMcpResource(uri: string): LocalMcpResourceDefinition | undefined {
        const local = LOCAL_MCP_RESOURCES.find((r) => r.uri === uri);
        if (local) return local;
        const proj = PROJECT_MCP_RESOURCES.find((r) => r.uri === uri);
        if (!proj) return undefined;
        const { relPath: _relPath, ...def } = proj;
        return def;
    }

    async function readResourcePayload(uri: string): Promise<string> {
        const projectSpec = PROJECT_MCP_RESOURCES.find((r) => r.uri === uri);
        if (projectSpec) {
            const abs = join(projectDir, projectSpec.relPath);
            if (!existsSync(abs)) {
                return `# ${projectSpec.name}\n\nArtifact \`${projectSpec.relPath}\` has not been generated yet. Run \`supacloud app compile\` to materialize it.\n`;
            }
            const text = await readFile(abs, "utf8");
            assertNoServiceRoleLeak(text);
            return text;
        }
        switch (uri) {
            case "supacloud://local/preview-errors": {
                const res = await callTool("preview_check", { limit: 20 });
                const text = res.content.map((c) => c.text).join("\n");
                assertNoServiceRoleLeak(text);
                return text;
            }
            case "supacloud://local/traces": {
                const traceRes = await fetchJsonWithTimeout(
                    fetchFn,
                    `${liteUrl}/_supacloud/debug/traces?limit=50`,
                    { method: "GET" },
                    5_000,
                ).catch((err) => ({ ok: false, status: 0, data: { error: err instanceof Error ? err.message : String(err) } }));
                const text = JSON.stringify({
                    liteReachable: traceRes.ok,
                    ...(isRecord(traceRes.data) ? traceRes.data : { data: traceRes.data }),
                }, null, 2);
                assertNoServiceRoleLeak(text);
                return text;
            }
            case "supacloud://local/doctor": {
                const res = await runAppTool({ action: "doctor", root: projectDir, format: "json" });
                const text = res.content.map((c) => c.text).join("\n");
                assertNoServiceRoleLeak(text);
                return text;
            }
            default:
                throw new Error(`Unknown MCP resource URI: ${uri}`);
        }
    }

    async function pollSubscribedResources(): Promise<string[]> {
        const updated: string[] = [];
        for (const uri of [...subscribedResourceSnapshots.keys()]) {
            if (await notifyResourceIfChanged(uri)) {
                updated.push(uri);
            }
        }
        return updated;
    }

    async function handleJsonRpcMessage(raw: unknown): Promise<Record<string, unknown> | null> {
        const parsedMessage = JSONRPCMessageSchema.safeParse(raw);
        if (!parsedMessage.success) {
            return {
                jsonrpc: "2.0",
                id: isRecord(raw) && (typeof raw.id === "string" || typeof raw.id === "number") ? raw.id : null,
                error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
            };
        }

        if (isJSONRPCNotification(parsedMessage.data)) {
            return null;
        }

        if (!isJSONRPCRequest(parsedMessage.data)) {
            return {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
            };
        }

        const { id, method } = parsedMessage.data;
        const params = isRecord(parsedMessage.data.params) ? parsedMessage.data.params : {};

        if (method.startsWith("notifications/")) {
            return null;
        }

        try {
            switch (method) {
                case "initialize":
                    return {
                        jsonrpc: "2.0",
                        id,
                        result: {
                            protocolVersion: LOCAL_MCP_PROTOCOL_VERSION,
                            capabilities: { tools: {}, resources: { subscribe: true }, prompts: {} },
                            serverInfo: {
                                name: LOCAL_MCP_SERVER_NAME,
                                version: packageMetadata.version,
                            },
                        },
                    };
                case "ping":
                    return { jsonrpc: "2.0", id, result: {} };
                case "tools/list":
                    return {
                        jsonrpc: "2.0",
                        id,
                        result: { tools: LOCAL_MCP_TOOLS },
                    };
                case "prompts/list":
                    return {
                        jsonrpc: "2.0",
                        id,
                        result: { prompts: LOCAL_MCP_PROMPTS },
                    };
                case "prompts/get": {
                    const promptName = typeof params.name === "string" ? params.name.trim() : "";
                    const promptArgs = isRecord(params.arguments) ? params.arguments : {};
                    const rendered = promptName ? renderLocalMcpPromptText(promptName, promptArgs) : null;
                    if (!rendered) {
                        return {
                            jsonrpc: "2.0",
                            id,
                            error: { code: -32602, message: `Unknown MCP prompt: ${promptName || "(missing)"}` },
                        };
                    }
                    return {
                        jsonrpc: "2.0",
                        id,
                        result: {
                            description: rendered.description,
                            messages: [
                                {
                                    role: "user",
                                    content: { type: "text", text: rendered.text },
                                },
                            ],
                        },
                    };
                }
                case "resources/list":
                    return {
                        jsonrpc: "2.0",
                        id,
                        result: { resources: listAvailableMcpResources() },
                    };
                case "resources/read": {
                    const uri = typeof params.uri === "string" ? params.uri.trim() : "";
                    const def = resolveKnownMcpResource(uri);
                    if (!uri || !def) {
                        return {
                            jsonrpc: "2.0",
                            id,
                            error: { code: -32602, message: `Unknown MCP resource URI: ${uri || "(missing)"}` },
                        };
                    }
                    const text = await readResourcePayload(uri);
                    return {
                        jsonrpc: "2.0",
                        id,
                        result: {
                            contents: [{ uri: def.uri, mimeType: def.mimeType, text }],
                        },
                    };
                }
                case "resources/subscribe": {
                    const uri = typeof params.uri === "string" ? params.uri.trim() : "";
                    const def = resolveKnownMcpResource(uri);
                    if (!uri || !def) {
                        return {
                            jsonrpc: "2.0",
                            id,
                            error: { code: -32602, message: `Unknown MCP resource URI: ${uri || "(missing)"}` },
                        };
                    }
                    const initial = await readResourcePayload(uri);
                    subscribedResourceSnapshots.set(uri, initial);
                    if (RUNTIME_EVENT_URIS.has(uri)) {
                        ensureRuntimeEventsStream();
                    } else if (FILE_WATCHED_URIS.has(uri)) {
                        ensureDoctorWatchers();
                    }
                    return { jsonrpc: "2.0", id, result: {} };
                }
                case "resources/unsubscribe": {
                    const uri = typeof params.uri === "string" ? params.uri.trim() : "";
                    if (!uri) {
                        return {
                            jsonrpc: "2.0",
                            id,
                            error: { code: -32602, message: "resources/unsubscribe requires params.uri" },
                        };
                    }
                    subscribedResourceSnapshots.delete(uri);
                    const timer = debounceTimers.get(uri);
                    if (timer) {
                        clearTimeout(timer);
                        debounceTimers.delete(uri);
                    }
                    if (![...RUNTIME_EVENT_URIS].some((u) => subscribedResourceSnapshots.has(u))) {
                        stopRuntimeEventsStream();
                    }
                    if (!hasAnyFileWatchedSubscription()) {
                        stopDoctorWatchers();
                    }
                    return { jsonrpc: "2.0", id, result: {} };
                }
                case "tools/call": {
                    const toolName = typeof params.name === "string" ? params.name : "";
                    if (!toolName) {
                        return {
                            jsonrpc: "2.0",
                            id,
                            error: { code: -32602, message: "tools/call requires params.name" },
                        };
                    }
                    const known = LOCAL_MCP_TOOLS.some((t) => t.name === toolName);
                    if (!known) {
                        return {
                            jsonrpc: "2.0",
                            id,
                            error: { code: -32602, message: `Unknown MCP tool: ${toolName}` },
                        };
                    }
                    try {
                        const result = await callTool(toolName, params.arguments);
                        return { jsonrpc: "2.0", id, result };
                    } catch (err) {
                        const message = err instanceof Error ? err.message : String(err);
                        return {
                            jsonrpc: "2.0",
                            id,
                            result: {
                                isError: true,
                                content: [{ type: "text", text: message }],
                            },
                        };
                    }
                }
                default:
                    return {
                        jsonrpc: "2.0",
                        id,
                        error: { code: -32601, message: `Method not found: ${method}` },
                    };
            }
        } catch (err) {
            return {
                jsonrpc: "2.0",
                id,
                error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
            };
        }
    }

    return {
        tools: LOCAL_MCP_TOOLS,
        resources: LOCAL_MCP_RESOURCES,
        subscribedResources: (): string[] => [...subscribedResourceSnapshots.keys()],
        pollSubscribedResources,
        callTool,
        handleJsonRpcMessage,
        dispose,
    };
}

export async function runLocalMcpStdioServer(options: {
    projectDir: string;
    liteUrl?: string;
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
    fetchFn?: typeof fetch;
    pollIntervalMs?: number;
}): Promise<void> {
    const input = options.input ?? process.stdin;
    const output = options.output ?? process.stdout;
    const handler = createLocalMcpHandler({
        projectDir: options.projectDir,
        liteUrl: options.liteUrl,
        fetchFn: options.fetchFn,
        onNotification: (note) => {
            output.write(`${JSON.stringify(note)}\n`);
        },
    });
    const rl = createInterface({ input, crlfDelay: Infinity });
    const pollTimer = setInterval(() => {
        if (handler.subscribedResources().length > 0) {
            void handler.pollSubscribedResources().catch(() => {});
        }
    }, options.pollIntervalMs ?? 2_000);
    pollTimer.unref?.();

    try {
        for await (const line of rl) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            let parsed: unknown;
            let response: Record<string, unknown> | null;
            try {
                parsed = JSON.parse(trimmed) as unknown;
                response = await handler.handleJsonRpcMessage(parsed);
            } catch (err) {
                response = {
                    jsonrpc: "2.0",
                    id: null,
                    error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" },
                };
            }
            if (response !== null) {
                output.write(`${JSON.stringify(response)}\n`);
            }
        }
    } finally {
        clearInterval(pollTimer);
        handler.dispose();
    }
}

import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import {
    analyzeProject,
    loadSupacloudConfig,
    mergeDeployManifestIntoSupacloudJson,
    projectSupacloudDeployManifestFromGraph,
    resolveSupacloudConfig,
    type ProjectedSupacloudDeployManifest,
} from "@supacloud/compiler";
import {
    adoptSqlMigrationsToZModel,
    type AdoptedZModelResult,
    type SqlMigrationInputFile,
} from "@supacloud/db";

function resolveInsideProjectRoot(root: string, relOrAbs: string, label: string): { abs: string; rel: string } {
    const normalizedRoot = resolve(root);
    const abs = resolve(normalizedRoot, relOrAbs);
    const rel = relative(normalizedRoot, abs).replaceAll("\\", "/");
    if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("/")) {
        throw new Error(`${label} must stay inside the project root: ${relOrAbs}`);
    }
    return { abs, rel };
}

export interface AdoptProjectSqlInput {
    readonly root: string;
    readonly migrationsDir?: string;
    readonly zmodelPath?: string;
    readonly policiesDir?: string;
    readonly write?: boolean;
    readonly force?: boolean;
}

export interface AdoptProjectSqlOutput {
    readonly ok: boolean;
    readonly dryRun: boolean;
    readonly migrationsDir: string;
    readonly scannedSqlFiles: readonly string[];
    readonly zmodelPath: string;
    readonly policiesDir: string;
    readonly modelsCount: number;
    readonly enumsCount: number;
    readonly customPolicyFiles: readonly string[];
    readonly warnings: readonly string[];
    readonly zmodel: string;
    readonly writtenFiles: readonly string[];
}

/**
 * Offline reverse-engineering tool (`supacloud app adopt-sql` / MCP `app_adopt_sql`):
 * parses forward PostgreSQL `supabase/migrations/*.sql` files and reconstructs `zenstack/schema.zmodel`
 * plus lossless `db/policies/<table>.sql` escape-hatch files for complex PostgreSQL RLS predicates.
 */
export async function adoptProjectSqlToZModel(input: AdoptProjectSqlInput): Promise<AdoptProjectSqlOutput> {
    const root = resolve(input.root);
    const defaultMigRel = existsSync(resolve(root, "supabase/migrations"))
        ? "supabase/migrations"
        : existsSync(resolve(root, "migrations"))
            ? "migrations"
            : "supabase/migrations";
    const migrationsInfo = resolveInsideProjectRoot(root, input.migrationsDir?.trim() || defaultMigRel, "--migrations-dir");
    const zmodelInfo = resolveInsideProjectRoot(root, input.zmodelPath?.trim() || "zenstack/schema.zmodel", "--zmodel");
    const policiesInfo = resolveInsideProjectRoot(root, input.policiesDir?.trim() || "db/policies", "--policies-dir");

    if (!existsSync(migrationsInfo.abs)) {
        throw new Error(`Migrations directory not found: ${migrationsInfo.rel}`);
    }

    const entries = (await readdir(migrationsInfo.abs))
        .filter((name) => name.endsWith(".sql"))
        .sort();
    if (entries.length === 0) {
        throw new Error(`No *.sql migration files found in ${migrationsInfo.rel}`);
    }

    const sqlInputs: SqlMigrationInputFile[] = [];
    for (const name of entries) {
        const sql = await readFile(join(migrationsInfo.abs, name), "utf8");
        sqlInputs.push({ name, sql });
    }

    const adopted: AdoptedZModelResult = await adoptSqlMigrationsToZModel(sqlInputs);

    const dryRun = input.write !== true;
    const writtenFiles: string[] = [];
    const customPolicyRelPaths = Object.keys(adopted.customPolicyFiles)
        .sort()
        .map((rel) => {
            const base = rel.startsWith("db/policies/") ? rel.slice("db/policies/".length) : rel;
            return `${policiesInfo.rel}/${base}`;
        });

    if (!dryRun) {
        if (existsSync(zmodelInfo.abs) && input.force !== true) {
            throw new Error(
                `Refusing to overwrite existing ${zmodelInfo.rel} without --force (preview without --write first).`,
            );
        }
        await mkdir(dirname(zmodelInfo.abs), { recursive: true });
        await writeFile(zmodelInfo.abs, adopted.zmodel, "utf8");
        writtenFiles.push(zmodelInfo.rel);

        for (const [rawKey, sqlContent] of Object.entries(adopted.customPolicyFiles).sort(([a], [b]) => a.localeCompare(b))) {
            const base = rawKey.startsWith("db/policies/") ? rawKey.slice("db/policies/".length) : rawKey;
            const target = resolveInsideProjectRoot(root, `${policiesInfo.rel}/${base}`, "policy file");
            await mkdir(dirname(target.abs), { recursive: true });
            await writeFile(target.abs, sqlContent, "utf8");
            writtenFiles.push(target.rel);
        }
    }

    return {
        ok: true,
        dryRun,
        migrationsDir: migrationsInfo.rel,
        scannedSqlFiles: entries.map((e) => `${migrationsInfo.rel}/${e}`),
        zmodelPath: zmodelInfo.rel,
        policiesDir: policiesInfo.rel,
        modelsCount: adopted.models.length,
        enumsCount: adopted.enums.length,
        customPolicyFiles: customPolicyRelPaths,
        warnings: adopted.warnings,
        zmodel: adopted.zmodel,
        writtenFiles,
    };
}

export interface SyncProjectDeployManifestInput {
    readonly root: string;
    readonly manifestPath?: string;
    readonly write?: boolean;
}

export interface SyncProjectDeployManifestOutput {
    readonly ok: boolean;
    readonly dryRun: boolean;
    readonly manifestPath: string;
    readonly changed: boolean;
    readonly driftReasons: readonly string[];
    readonly projected: ProjectedSupacloudDeployManifest;
    readonly manifestJson: string;
    readonly writtenFile?: string;
}

/**
 * Converges `@Schedule(...)`, `@Job(...)`, and `supacloud.config.ts` `envSchema` secrets
 * into `supacloud.json` (`backend.schedules`, `backend.functions`, `context.environments.<env>.secret_names`).
 */
export async function syncProjectDeployManifest(
    input: SyncProjectDeployManifestInput,
): Promise<SyncProjectDeployManifestOutput> {
    const root = resolve(input.root);
    const manifestInfo = resolveInsideProjectRoot(root, input.manifestPath?.trim() || "supacloud.json", "--manifest-path");
    const loadedConfig = await loadSupacloudConfig(root);
    const defaults = resolveSupacloudConfig(loadedConfig, root);
    const srcRoot = loadedConfig.root ? resolve(root, loadedConfig.root) : defaults.rootDir;
    const analyzeTarget = existsSync(srcRoot) ? srcRoot : root;

    const graph = await analyzeProject(analyzeTarget);
    const projected = projectSupacloudDeployManifestFromGraph(graph, {
        ...(loadedConfig.envSchema ? { envSchema: loadedConfig.envSchema } : {}),
    });

    let existingRaw: Record<string, unknown> = {
        version: "1",
        default_environment: "production",
    };
    if (existsSync(manifestInfo.abs)) {
        const rawText = (await readFile(manifestInfo.abs, "utf8")).replace(/^\s*\/\/.*$/gm, "");
        const parsed = JSON.parse(rawText) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            existingRaw = parsed as Record<string, unknown>;
        }
    }

    const merged = mergeDeployManifestIntoSupacloudJson(existingRaw, projected);
    const manifestJson = `${JSON.stringify(merged.nextConfig, null, 2)}\n`;
    const dryRun = input.write !== true;
    let writtenFile: string | undefined;

    if (!dryRun && (merged.changed || !existsSync(manifestInfo.abs))) {
        await mkdir(dirname(manifestInfo.abs), { recursive: true });
        await writeFile(manifestInfo.abs, manifestJson, "utf8");
        writtenFile = manifestInfo.rel;
    }

    return {
        ok: true,
        dryRun,
        manifestPath: manifestInfo.rel,
        changed: merged.changed,
        driftReasons: merged.driftReasons,
        projected,
        manifestJson,
        ...(writtenFile ? { writtenFile } : {}),
    };
}

/**
 * Canonical renderer for `packages/cli/skills/supacloud/references/vibecoding-autogen.md`.
 * Guarded by `skill-consistency.test.ts` so the bundled AI skill reference never drifts from
 * `@supacloud/db`, `@supacloud/compiler`, and `@supacloud/cli` auto-generation capabilities.
 */
export function renderBundledVibecodingAutogenSkillRef(): string {
    return [
        "# Declarative Vibecoding Auto-Generation Reference",
        "",
        "<!-- GENERATED BY renderBundledVibecodingAutogenSkillRef — DO NOT EDIT OUT OF SYNC -->",
        "",
        "SupaCloud treats `zenstack/schema.zmodel`, `@supacloud/app` decorators (`@Module`, `@Controller`, `@Command`, `@Job`, `@Schedule`), and `supacloud.config.ts` as the single source of truth. Never hand-edit `generated/**` or `.supacloud/ai-digest.md`.",
        "",
        "## 1. ZModel Declarative Data-Plane & Full-Stack Annotations",
        "",
        "| ZModel / Doc Annotation | Data-Plane Projection (`app schema-diff`) | Compiler Artifacts (`app compile`) |",
        "| --- | --- | --- |",
        "| `@@allow(\"read,create,update\", ...)` / `@@deny(...)` | Multi-role (`anon` + `authenticated`) InitPlan RLS + `FORCE ROW LEVEL SECURITY` + column ACLs | `generated/rls-matrix.ts`, `generated/ui-catalog.ts`, `generated/dev-personas.ts` |",
        "| `@@meta(\"supacloud:rls\", \"sql\")` | Lossless composite `db/policies/<table>.sql` AST-diffed RLS escape hatch | Preserved in `app schema-diff` & `app adopt-sql` |",
        "| `@@meta(\"supacloud:optimisticLock\", \"true\")` | Monotonic `version` concurrency guard `BEFORE UPDATE` trigger | `generated/models.schema.ts`, `generated/tx.ts` |",
        "| `@@meta(\"supacloud:audit\", \"true\")` | Append-only `public.supacloud_audit_logs` trigger with automatic `@pii` `[REDACTED]` masking | Audited entity digest in `.supacloud/ai-digest.md` |",
        "| `@@meta(\"supacloud:transitions\", \"status: a->b, b->c\\|d\")` | 3-tier FSM: PG `ERRCODE 23514` trigger + TypeScript guards + UI next-state filter | `generated/fsm.ts`, `generated/ui-catalog.ts` |",
        "| `@@meta(\"supacloud:approval\", \"key=...;version=v1;transitions=...\")` | Durable optimistic-concurrency approval workflow transitions | `generated/approvals.ts` (`@supacloud/approval/compiler` XState definitions) |",
        "| `@@meta(\"supacloud:hybridSearch\", \"fields=title,body;dim=1536\")` | `pgvector` HNSW (<=2000d) + `tsvector` GIN + `match_<table>_hybrid` RRF `SECURITY INVOKER` RPC | `generated/hybrid-search.ts` |",
        "| `@@meta(\"supacloud:outbox\", \"queue=...;events=insert,update\")` | Transactional `public.supacloud_outbox_events` + `SECURITY DEFINER` `pgmq.send` PII-masked CloudEvents 1.0 trigger | `generated/events.schema.ts` |",
        "| `@@meta(\"supacloud:softDelete\", \"deletedAt\")` | `AS RESTRICTIVE FOR SELECT` `deleted_at IS NULL` policy + partial index + `soft_delete_<table>` / `restore_<table>` RPCs | Reflected in `.zmodel` LSP hover SQL preview |",
        "| `@@meta(\"supacloud:realtime\", \"full\")` / `supacloud:realtimeChannel` | `supabase_realtime` publication + `REPLICA IDENTITY FULL` + `realtime.messages` topic RLS | `generated/queries.ts` (`@supacloud/query` & `@supacloud/app-svelte` Realtime dispatcher) |",
        "| `/// @pii.mask(\"email\"\\|\"phone\")` / `/// @pii.hash` / `/// @pii.drop` | Masked `[REDACTED]` in audit & outbox JSONB payloads | `generated/pii.ts`, `generated/office-contracts.ts` (excluded from Excel/CSV/Word exports) |",
        "| `/// @ui.label(...)`, `/// @ui.badge(...)`, `/// @ui.i18n(\"zh-CN:..., en-US:...\")` | Read-only schema doc metadata | `generated/ui-catalog.ts`, `generated/i18n.ts`, `generated/office-contracts.ts` |",
        "",
        "## 2. Application Decorators & Deploy Manifest Convergence",
        "",
        "- `@Command({ name, permission, idempotency: \"required\", transaction: \"required\" })` + controller `@Get(..., { tags })` / `@Post(..., { command, invalidateTags })` project:",
        "  - `generated/commands.ts` (4-state duplicate-safe `AuthoritativeCommandScope`)",
        "  - `generated/cache-tags.ts` & `generated/queries.ts` (typed cache tags, Realtime invalidation, and offline outbox command descriptors)",
        "  - `generated/api-smoke.ts` (unauthenticated `401`/`403` guard + `Idempotency-Key` duplicate-replay smoke runner)",
        "- `@Job(...)` + `@Schedule({ cron: \"0 * * * *\", overlapPolicy: \"skip\" })` + `envSchema` converge directly into `supacloud.json` (`backend.schedules`, `backend.functions`, and `secret_names`).",
        "",
        "## 3. Golden-Path Auto-Generation CLI Commands",
        "",
        "```bash",
        "# Greenfield enterprise reference blueprint (all Round 1-4 capabilities pre-wired under enterprise governance)",
        "supacloud app init --root . --name my-enterprise-app --template enterprise-vibecoding",
        "",
        "# Brownfield adoption: reverse-generate zenstack/schema.zmodel + db/policies/*.sql from existing SQL migrations",
        "supacloud app adopt-sql --root . --migrations-dir supabase/migrations --write",
        "",
        "# Forward ZModel -> PostgreSQL DDL + RLS + FSM + Hybrid Search + Outbox + Soft-Delete delta",
        "supacloud app schema-diff --root . --write --format json",
        "",
        "# Scaffold full-stack vertical slice (contracts, durable commands, controller, test, UI panel)",
        "supacloud app generate --kind slice --model Order --permission orders:write --format json",
        "",
        "# Converge @Schedule, @Job, and envSchema required secrets into supacloud.json",
        "supacloud app sync-manifest --root . --write --format json",
        "",
        "# Compile all generated/** artifacts, refresh .supacloud/ai-digest.md, and run self-heal + focused tests",
        "supacloud app compile --root . --format json",
        "supacloud app doctor --root . --format json",
        "supacloud app heal --root . --write --format json",
        "supacloud app verify --changed --format json",
        "```",
        "",
        "## 4. Zero-Glue Runtime & Svelte 5 Consumers (Round 4)",
        "",
        "```ts",
        "// 1) Svelte 5 Realtime CacheTag invalidation, Dev Persona RLS switcher, i18n & PII-safe CSV/Word export (@supacloud/app-svelte)",
        "const rtStore = createVibecodingRealtimeStore({ bindings: GENERATED_REALTIME_QUERY_BINDINGS, commandInvalidations: GENERATED_COMMAND_INVALIDATIONS });",
        "const personaStore = createDevPersonaStore({ personas: GENERATED_DEV_PERSONAS, isProduction: import.meta.env.PROD });",
        "const office = createOfficeTabularAdapter(GENERATED_OFFICE_CONTRACTS); // office.exportCsv(table, rows) strips @pii & neutralizes =+-@ formulas",
        "",
        "// 2) Transactional Outbox Relay & Approval SLA Sweeper (@supacloud/worker/outbox-relay & @supacloud/worker/approval-sla)",
        "const relay = createOutboxRelayEngine({ store: createPostgresOutboxRelayStore(pgPool), handlers: { \"orders.insert\": deliverWebhook } });",
        "const slaSweeper = createApprovalSlaSweeper({ workflow: ORDER_APPROVAL_DEFINITION, slaPolicies, listActiveInstances });",
        "",
        "// 3) Durable XState Approval Model directly from generated/approvals.ts (@supacloud/approval/compiler)",
        "const approval = createApprovalModelFromGenerated(ORDER_APPROVAL_DEFINITION, createRoleBasedApprovalGuards({ isManager: { anyOfRoles: [\"manager\"], forbidSelfApproval: true } }));",
        "```",
        "",
    ].join("\n");
}

import { createHash } from "node:crypto";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
    JSONRPCMessageSchema,
    isJSONRPCNotification,
    isJSONRPCRequest,
} from "@modelcontextprotocol/sdk/types.js";
import packageMetadata from "../../../package.json" with { type: "json" };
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
import {
    LOCAL_MCP_PROMPTS,
    LOCAL_MCP_PROTOCOL_VERSION,
    LOCAL_MCP_RESOURCES,
    LOCAL_MCP_SERVER_NAME,
    LOCAL_MCP_TOOLS,
    PROJECT_MCP_RESOURCES,
    appendWorkspaceCheckpoint,
    assertNoServiceRoleLeak,
    assertSafeLoopbackLiteUrl,
    captureWorkspaceGitTree,
    defaultRunBunTest,
    defaultRunLiteCli,
    fetchJsonWithTimeout,
    formatTimestampForMigration,
    isRecord,
    readConfiguredAppHostUrls,
    readLocalMigrationsAndSeed,
    readWorkspaceCheckpoints,
    renderLocalMcpPromptText,
    resolveInsideProjectDir,
    resolveLocalLiteUrl,
    restoreWorkspaceGitTree,
    runPlaywrightPreviewSnapshot,
    sanitizeMigrationSlug,
    type LocalCheckpointRecord,
    type LocalMcpHandlerOptions,
    type LocalMcpResourceDefinition,
    type LocalMcpToolResult,
} from "./mcp-stdio-catalog";
export {
    LOCAL_MCP_PROTOCOL_VERSION,
    LOCAL_MCP_SERVER_NAME,
    type LocalMcpToolDefinition,
    type LocalMcpToolResult,
    type LocalMcpResourceDefinition,
    LOCAL_MCP_RESOURCES,
    type ProjectMcpResourceSpec,
    PROJECT_MCP_RESOURCES,
    type LocalMcpPromptArgument,
    type LocalMcpPromptDefinition,
    LOCAL_MCP_PROMPTS,
    type LiteCliExecInput,
    type LiteCliExecOutput,
    type PreviewSnapshotCapture,
    type LocalMcpHandlerOptions,
    assertSafeLoopbackLiteUrl,
    resolveLocalLiteUrl,
    assertNoServiceRoleLeak,
    LOCAL_MCP_TOOLS,
} from "./mcp-stdio-catalog";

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

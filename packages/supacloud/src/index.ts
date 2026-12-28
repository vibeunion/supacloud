#!/usr/bin/env bun
/**
 * supacloudctl — Unified entry point (umbrella dispatcher).
 *
 * A single `supacloudctl` command routes subcommands to corresponding workspace packages:
 *   supacloudctl cli   <args...>   → @supacloud/cli   (project-level developer tools)
 *   supacloudctl admin <args...>   → @supacloud/admin (platform operations tools)
 *
 * General distribution defaults to fully offline; checks npm latest dist-tag only when explicitly requested.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

interface Subcommand {
    pkg: string;
    bin: string;
    desc: string;
}

export const SUBCOMMANDS: Record<string, Subcommand> = {
    cli: { pkg: "@supacloud/cli", bin: "supacloud", desc: "@supacloud/cli 项目级开发工具" },
    admin: { pkg: "@supacloud/admin", bin: "supacloud-admin", desc: "@supacloud/admin 平台运维工具" },
};

interface InstalledPackage {
    entry: string;
    version: string | null;
}

interface LaunchPlan {
    mode: "local";
    command: string;
    args: string[];
    shell: boolean;
    updateNotice?: string;
}

interface LaunchPlanOptions {
    env?: Record<string, string | undefined>;
    fetchLatest?: (pkgName: string, env?: Record<string, string | undefined>) => Promise<string | null>;
    resolveInstalled?: (pkgName: string) => InstalledPackage | null;
    nodePath?: string;
}

export interface UpdateCheckResult {
    packageName: string;
    currentVersion: string | null;
    latestVersion: string | null;
    status: "update_available" | "up_to_date" | "registry_unavailable" | "not_installed";
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>;

/** Resolve subpackage entrypoint (package.json main -> dist/index.js). Returns null if uninstalled. */
export function resolveSubpackageEntry(pkgName: string): string | null {
    try {
        return require.resolve(pkgName);
    } catch {
        return null;
    }
}

const COMMAND = "supacloudctl";
const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org/";
const AUTO_UPDATE_TIMEOUT_MS = 2_000;

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readPackageVersion(packageJsonPath: string): string | null {
    try {
        const parsed: unknown = JSON.parse(readFileSync(packageJsonPath, "utf8"));
        if (isRecord(parsed) && typeof parsed.version === "string") return parsed.version;
    } catch {
        // Retain unknown version when metadata is invalid; still only execute locally installed entrypoint.
    }
    return null;
}

function packageJsonMatches(path: string, pkgName: string): boolean {
    try {
        const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
        return isRecord(parsed) && parsed.name === pkgName;
    } catch {
        return false;
    }
}

function findPackageJsonFromEntry(entry: string, pkgName: string): string | null {
    let dir = dirname(entry);
    const root = parse(dir).root;

    while (dir && dir !== root) {
        const candidate = join(dir, "package.json");
        if (existsSync(candidate) && packageJsonMatches(candidate, pkgName)) {
            return candidate;
        }
        dir = dirname(dir);
    }

    return null;
}

export function resolveInstalledPackage(pkgName: string): InstalledPackage | null {
    const entry = resolveSubpackageEntry(pkgName);
    if (!entry) return null;

    let packageJsonPath: string | null = null;
    try {
        packageJsonPath = require.resolve(`${pkgName}/package.json`);
    } catch {
        packageJsonPath = findPackageJsonFromEntry(entry, pkgName);
    }

    return {
        entry,
        version: packageJsonPath ? readPackageVersion(packageJsonPath) : null,
    };
}

export function isAutoUpdateDisabled(env: Record<string, string | undefined> = process.env): boolean {
    const noAutoUpdate = env.SUPACLOUD_NO_AUTO_UPDATE;
    if (noAutoUpdate && !["0", "false", "no", "off"].includes(noAutoUpdate.toLowerCase())) {
        return true;
    }

    const autoUpdate = env.SUPACLOUD_AUTO_UPDATE;
    return Boolean(autoUpdate && ["0", "false", "no", "off"].includes(autoUpdate.toLowerCase()));
}

export function isAutoUpdateEnabled(env: Record<string, string | undefined> = process.env): boolean {
    if (isAutoUpdateDisabled(env)) return false;
    return Boolean(env.SUPACLOUD_AUTO_UPDATE);
}

export function getNpmRegistry(env: Record<string, string | undefined> = process.env): string {
    const registry =
        env.SUPACLOUD_NPM_REGISTRY ||
        env.npm_config_registry ||
        env.NPM_CONFIG_REGISTRY ||
        DEFAULT_NPM_REGISTRY;
    return registry.endsWith("/") ? registry : `${registry}/`;
}

export function buildLatestMetadataUrl(pkgName: string, registry = DEFAULT_NPM_REGISTRY): string {
    const base = registry.endsWith("/") ? registry : `${registry}/`;
    const encodedName = encodeURIComponent(pkgName).replace(/^%40/, "@");
    return `${base}${encodedName}/latest`;
}

export async function fetchLatestVersion(
    pkgName: string,
    env: Record<string, string | undefined> = process.env,
    fetchImpl?: FetchLike,
): Promise<string | null> {
    const activeFetch: FetchLike | undefined = fetchImpl ?? globalThis.fetch;
    if (!activeFetch) return null;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), AUTO_UPDATE_TIMEOUT_MS);

    try {
        const response = await activeFetch(buildLatestMetadataUrl(pkgName, getNpmRegistry(env)), {
            headers: { Accept: "application/json" },
            signal: controller.signal,
        });
        if (!response.ok) return null;

        const metadata: unknown = await response.json();
        if (isRecord(metadata) && typeof metadata.version === "string") {
            return metadata.version;
        }
        return null;
    } catch {
        return null;
    } finally {
        clearTimeout(timeout);
    }
}

function parseSemver(version: string): { main: number[]; prerelease: string | null } | null {
    const match = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
    if (!match) return null;

    return {
        main: [Number(match[1]), Number(match[2]), Number(match[3])],
        prerelease: match[4] ?? null,
    };
}

export function compareSemver(left: string, right: string): number {
    const a = parseSemver(left);
    const b = parseSemver(right);
    if (!a || !b) return left.localeCompare(right);

    for (let i: number = 0; i < 3; i += 1) {
        if (a.main[i] !== b.main[i]) return a.main[i] > b.main[i] ? 1 : -1;
    }

    if (a.prerelease === b.prerelease) return 0;
    if (!a.prerelease) return 1;
    if (!b.prerelease) return -1;
    return a.prerelease.localeCompare(b.prerelease);
}

export function isNewerVersion(latestVersion: string, currentVersion: string | null): boolean {
    if (!currentVersion) return true;
    return compareSemver(latestVersion, currentVersion) > 0;
}

async function updateNoticeForLaunch(
    target: Subcommand,
    installed: InstalledPackage,
    env: Record<string, string | undefined>,
    fetchLatest: NonNullable<LaunchPlanOptions["fetchLatest"]>,
): Promise<string | undefined> {
    if (!isAutoUpdateEnabled(env)) return undefined;
    const latestVersion = await fetchLatest(target.pkg, env);
    if (!latestVersion || !isNewerVersion(latestVersion, installed.version)) return undefined;
    return installed.version
        ? `${target.pkg} ${latestVersion} 可用；当前固定使用已安装版本 ${installed.version}。请显式运行包管理器更新。`
        : `${target.pkg} ${latestVersion} 可用；已安装版本无法识别，请通过包管理器检查锁定版本。`;
}

export async function createLaunchPlan(
    target: Subcommand,
    forwardedArgs: string[],
    options: LaunchPlanOptions = {},
): Promise<LaunchPlan> {
    const env = options.env ?? process.env;
    const resolveInstalled = options.resolveInstalled ?? resolveInstalledPackage;
    const fetchLatest = options.fetchLatest ?? fetchLatestVersion;
    const installed = resolveInstalled(target.pkg);

    if (!installed) {
        throw new Error(`${target.pkg} 未安装。请先通过包管理器显式安装固定版本。`);
    }

    const updateNotice = await updateNoticeForLaunch(target, installed, env, fetchLatest);

    return {
        mode: "local",
        command: options.nodePath ?? process.execPath,
        args: [installed.entry, ...forwardedArgs],
        shell: false,
        ...(updateNotice ? { updateNotice } : {}),
    };
}

export async function checkUpdate(
    target: Subcommand,
    options: LaunchPlanOptions = {},
): Promise<UpdateCheckResult> {
    const env = options.env ?? process.env;
    const resolveInstalled = options.resolveInstalled ?? resolveInstalledPackage;
    const fetchLatest = options.fetchLatest ?? fetchLatestVersion;
    const installed = resolveInstalled(target.pkg);
    if (!installed) return missingPackageCheck(target.pkg);

    const latestVersion = await fetchLatest(target.pkg, env);
    if (!latestVersion) return unavailableRegistryCheck(target.pkg, installed.version);
    return completedUpdateCheck(target.pkg, installed.version, latestVersion);
}

function missingPackageCheck(packageName: string): UpdateCheckResult {
    return { packageName, currentVersion: null, latestVersion: null, status: "not_installed" };
}

function unavailableRegistryCheck(packageName: string, currentVersion: string | null): UpdateCheckResult {
    return { packageName, currentVersion, latestVersion: null, status: "registry_unavailable" };
}

function completedUpdateCheck(packageName: string, currentVersion: string | null, latestVersion: string): UpdateCheckResult {
    const status = isNewerVersion(latestVersion, currentVersion) ? "update_available" : "up_to_date";
    return { packageName, currentVersion, latestVersion, status };
}

function formatUpdateCheck(check: UpdateCheckResult): string {
    switch (check.status) {
        case "update_available":
            return `${check.packageName}: ${check.latestVersion} 可用（当前 ${check.currentVersion ?? "未知"}）`;
        case "up_to_date":
            return `${check.packageName}: 已是最新版本 ${check.currentVersion ?? check.latestVersion ?? "未知"}`;
        case "not_installed":
            return `${check.packageName}: 未安装`;
        case "registry_unavailable":
            return `${check.packageName}: 无法从 npm registry 获取版本信息`;
    }
}

export function buildHelp(): string {
    const subcommandHelp = Object.entries(SUBCOMMANDS)
        .map(([name, sub]) => `  ${name.padEnd(6)} ${sub.desc}`)
        .join("\n");
    return `
╔═══════════════════════════════════════════════════════════╗
║  supacloudctl                                            ║
║  统一入口 · 路由到项目级 CLI 与平台运维 CLI              ║
╚═══════════════════════════════════════════════════════════╝

用法

  ${COMMAND} <子命令> [args...]
  ${COMMAND} check-update [cli|admin]
  ${COMMAND} --help

子命令

${subcommandHelp}

示例

  ${COMMAND} cli login
  ${COMMAND} cli status
  ${COMMAND} cli project get
  ${COMMAND} cli gateway routes --ref <ref>
  ${COMMAND} admin login
  ${COMMAND} admin status
  ${COMMAND} admin project list
  ${COMMAND} admin ssh ping
  ${COMMAND} check-update
  ${COMMAND} check-update cli

普通分发默认不访问 npm，始终运行已安装的固定版本。
使用 check-update 显式查询更新；SUPACLOUD_AUTO_UPDATE=1 可选择恢复分发前提示。
`;
}

async function runUpdateCheckCommand(args: string[]): Promise<never> {
    const targetName = args[1];
    if (args.length > 2 || (targetName && !SUBCOMMANDS[targetName])) {
        console.error(`❌ 未知更新检查目标: ${targetName ?? ""}`);
        process.exit(1);
    }
    const targets = targetName ? [SUBCOMMANDS[targetName]] : Object.values(SUBCOMMANDS);
    const checks = await Promise.all(targets.map((target) => checkUpdate(target)));
    for (const check of checks) console.log(formatUpdateCheck(check));
    const failed = checks.some((check) => ["registry_unavailable", "not_installed"].includes(check.status));
    process.exit(failed ? 1 : 0);
}

const REMOTE_UMBRELLA_APP_ACTIONS = new Set([
    "status", "evidence", "history", "logs", "deploy-plan", "diff", "configure",
    "upload", "deploy", "rollback", "rollback-plan", "reconcile", "retire",
    "preview", "previews", "preview-plan", "preview-create", "preview-list",
    "preview-status", "preview-reconcile", "preview-cleanup", "preview-pr",
    "promote", "promote-plan", "promote-status", "promote-reconcile",
    "transfer", "transfer-plan",
]);

const LOCAL_UMBRELLA_DB_ACTIONS = new Set([
    "generate", "check", "assess", "sql-impact", "sql_impact", "adopt", "infer",
]);

export const HOST_LIFECYCLE_SUBCOMMANDS = new Set([
    "status",
    "switch",
    "preflight-db",
    "rollback",
    "cleanup",
    "addon",
    "preflight",
    "doctor",
    "install",
    "test-db",
    "upgrade",
    "host-agent",
]);

const UMBRELLA_VALUE_FLAGS = new Set([
    "-e",
    "--env",
    "--env-file",
    "--confirm-production",
    "--confirm-target",
    "--format",
    "--root",
    "-r",
    "--ref",
    "--project-ref",
    "--project_ref",
    "--project-dir",
    "--project_dir",
    "--cwd",
    "--dir",
    "--workdir",
    "--url",
    "--api-url",
    "--profile",
    "--lite_url",
    "--lite-url",
]);

function isNonJsExecutableCandidate(candidatePath: string, selfFilePath: string): boolean {
    if (!existsSync(candidatePath)) return false;
    try {
        const realCandidate = realpathSync(candidatePath);
        const realSelf = existsSync(selfFilePath) ? realpathSync(selfFilePath) : resolve(selfFilePath);
        if (realCandidate === realSelf) return false;
        if (/\.(?:[mc]?js|[mc]?ts)$/i.test(realCandidate)) return false;
        const fd = openSync(realCandidate, "r");
        try {
            const buf = Buffer.alloc(128);
            const bytesRead = readSync(fd, buf, 0, buf.length, 0);
            if (bytesRead >= 2 && buf[0] === 0x23 && buf[1] === 0x21) {
                const header = buf.subarray(0, bytesRead).toString("utf8");
                const firstLine = header.split(/\r?\n/, 1)[0] ?? "";
                if (/\b(?:node|bun|tsx|ts-node)\b/i.test(firstLine)) {
                    return false;
                }
            }
        } finally {
            closeSync(fd);
        }
        return true;
    } catch {
        return false;
    }
}

function extractUmbrellaPositionals(args: readonly string[]): string[] {
    const positionals: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
        const token = args[i];
        if (!token) continue;
        if (token === "--") {
            positionals.push(...args.slice(i + 1));
            break;
        }
        if (UMBRELLA_VALUE_FLAGS.has(token)) {
            i += 1;
            continue;
        }
        if (token.startsWith("-")) continue;
        positionals.push(token);
    }
    return positionals;
}

function isLocalTsCliForwardedArgs(forwardedArgs: readonly string[]): boolean {
    const positionals = extractUmbrellaPositionals(forwardedArgs);
    const cmd = positionals[0];
    const act = positionals[1];
    if (cmd === "init" || cmd === "dev" || cmd === "onboard" || cmd === "preview" || cmd === "config" || cmd === "env" || cmd === "permissions" || cmd === "pipeline") {
        return true;
    }
    if (cmd === "mcp") {
        return (act === undefined || act === "serve") && !forwardedArgs.includes("--remote");
    }
    if (cmd === "app" && act && act !== "help") return !REMOTE_UMBRELLA_APP_ACTIONS.has(act);
    if (cmd === "db" && act) return LOCAL_UMBRELLA_DB_ACTIONS.has(act);
    return false;
}

export function resolveNativeSupacloudCtlBinary(
    env: Record<string, string | undefined> = process.env,
): { readonly command: string; readonly prefixArgs: readonly string[] } | null {
    if (env.SUPACLOUD_FORCE_LEGACY === "true") return null;
    const pref = env.SUPACLOUD_PREFER_NATIVE_UMBRELLA;
    if (pref === "false" || pref === "0") return null;
    if (pref !== "true" && pref !== "1" && env.NODE_ENV === "test") return null;

    const selfFilePath = fileURLToPath(import.meta.url);
    for (const explicit of [env.SUPACLOUD_PLATFORMD_BIN, env.SUPACLOUD_UMBRELLA_NATIVE_BIN]) {
        if (explicit?.trim() && isNonJsExecutableCandidate(explicit.trim(), selfFilePath)) {
            return { command: explicit.trim(), prefixArgs: ["supacloudctl"] };
        }
    }
    const here = dirname(selfFilePath);
    const repoRoot = resolve(here, "../../..");
    for (const candidate of [
        resolve(repoRoot, "crates/target/release/supacloud-platformd"),
        resolve(repoRoot, "crates/target/debug/supacloud-platformd"),
        "/usr/local/bin/supacloud-platformd",
        "/opt/supacloud/current/core/bin/supacloud-platformd",
    ]) {
        if (isNonJsExecutableCandidate(candidate, selfFilePath)) {
            return { command: candidate, prefixArgs: ["supacloudctl"] };
        }
    }
    const pathVar = env.PATH;
    if (pathVar) {
        for (const dir of pathVar.split(delimiter)) {
            if (!dir) continue;
            const multiPath = join(dir, "supacloud-platformd");
            if (isNonJsExecutableCandidate(multiPath, selfFilePath)) {
                return { command: multiPath, prefixArgs: ["supacloudctl"] };
            }
        }
    }
    return null;
}

export function resolveNativeUmbrellaBinary(
    target: Subcommand,
    env: Record<string, string | undefined> = process.env,
    forwardedArgs: readonly string[] = [],
): { readonly command: string; readonly prefixArgs: readonly string[] } | null {
    if (env.SUPACLOUD_FORCE_LEGACY === "true") return null;
    const pref = env.SUPACLOUD_PREFER_NATIVE_UMBRELLA;
    if (pref === "false" || pref === "0") return null;
    if (pref !== "true" && pref !== "1" && env.NODE_ENV === "test") return null;
    if (target.bin === "supacloud" && isLocalTsCliForwardedArgs(forwardedArgs)) return null;

    const selfFilePath = fileURLToPath(import.meta.url);
    const dedicatedName = target.bin === "supacloud-admin" ? "supacloud-admin" : "supacloud-cli";
    const subRole = target.bin === "supacloud-admin" ? "admin-cli" : "project-cli";
    const explicit = target.bin === "supacloud-admin"
        ? env.SUPACLOUD_ADMIN_NATIVE_BIN
        : env.SUPACLOUD_CLI_NATIVE_BIN;
    if (explicit?.trim() && isNonJsExecutableCandidate(explicit.trim(), selfFilePath)) {
        return { command: explicit.trim(), prefixArgs: [] };
    }
    const umbrellaBin = env.SUPACLOUD_UMBRELLA_NATIVE_BIN?.trim();
    if (umbrellaBin && isNonJsExecutableCandidate(umbrellaBin, selfFilePath)) {
        return { command: umbrellaBin, prefixArgs: [subRole] };
    }

    const here = dirname(selfFilePath);
    const localBin = resolve(here, `../bin/${dedicatedName}`);
    if (isNonJsExecutableCandidate(localBin, selfFilePath)) return { command: localBin, prefixArgs: [] };

    const repoRoot = resolve(here, "../../..");
    for (const candidate of [
        resolve(repoRoot, `crates/target/release/${dedicatedName}`),
        resolve(repoRoot, `crates/target/debug/${dedicatedName}`),
    ]) {
        if (isNonJsExecutableCandidate(candidate, selfFilePath)) return { command: candidate, prefixArgs: [] };
    }
    for (const multi of [
        resolve(repoRoot, "crates/target/release/supacloud-platformd"),
        resolve(repoRoot, "crates/target/debug/supacloud-platformd"),
    ]) {
        if (isNonJsExecutableCandidate(multi, selfFilePath)) return { command: multi, prefixArgs: [subRole] };
    }

    const pathVar = env.PATH;
    if (pathVar) {
        for (const dir of pathVar.split(delimiter)) {
            if (!dir) continue;
            const dedicatedPath = join(dir, dedicatedName);
            if (isNonJsExecutableCandidate(dedicatedPath, selfFilePath)) return { command: dedicatedPath, prefixArgs: [] };
            const multiPath = join(dir, "supacloud-platformd");
            if (isNonJsExecutableCandidate(multiPath, selfFilePath)) return { command: multiPath, prefixArgs: [subRole] };
        }
    }
    return null;
}

async function dispatchSubcommand(target: Subcommand, forwardedArgs: string[]): Promise<void> {
    const nativeTarget = resolveNativeUmbrellaBinary(target, process.env, forwardedArgs);
    if (nativeTarget) {
        const loopGuardEnv: NodeJS.ProcessEnv = target.bin === "supacloud-admin"
            ? { ...process.env, SUPACLOUD_FROM_TS_ADMIN: "1" }
            : { ...process.env, SUPACLOUD_FROM_TS_CLI: "1" };
        const childProcess = Bun.spawn([nativeTarget.command, ...nativeTarget.prefixArgs, ...forwardedArgs], {
            stdio: ["inherit", "inherit", "inherit"],
            env: loopGuardEnv,
        });
        const exitCode = await childProcess.exited;
        process.exit(exitCode ?? 1);
    }
    const launchPlan = await createLaunchPlan(target, forwardedArgs);
    if (launchPlan.updateNotice) console.error(`ℹ️ ${launchPlan.updateNotice}`);
    try {
        const childProcess = Bun.spawn([launchPlan.command, ...launchPlan.args], {
            stdio: ["inherit", "inherit", "inherit"],
        });
        const exitCode = await childProcess.exited;
        process.exit(exitCode ?? 1);
    } catch (error: unknown) {
        console.error(`❌ 启动 ${target.pkg} 失败: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }
}

async function run(args: string[]): Promise<void> {
    const subcommandName = args[0];

    if (!subcommandName || subcommandName === "--help" || subcommandName === "-h" || subcommandName === "help") {
        console.error(buildHelp());
        process.exit(0);
    }

    if (subcommandName === "check-update") await runUpdateCheckCommand(args);

    if (HOST_LIFECYCLE_SUBCOMMANDS.has(subcommandName)) {
        const nativeCtl = resolveNativeSupacloudCtlBinary();
        if (nativeCtl) {
            const childProcess = Bun.spawn([nativeCtl.command, ...nativeCtl.prefixArgs, ...args], {
                stdio: ["inherit", "inherit", "inherit"],
            });
            const exitCode = await childProcess.exited;
            process.exit(exitCode ?? 1);
        }
        console.error(`❌ 宿主机运维子命令 '${subcommandName}' 需要安装原生二进制 supacloud-platformd（或宿主机脚本 /usr/local/bin/supacloudctl）。`);
        process.exit(1);
    }

    const target = SUBCOMMANDS[subcommandName];
    if (!target) {
        console.error(`❌ 未知子命令: ${subcommandName}\n`);
        console.error(buildHelp());
        process.exit(1);
    }
    await dispatchSubcommand(target, args.slice(1));
}

export function isMainModule(moduleUrl: string, argvEntry = process.argv[1]): boolean {
    if (!argvEntry) return false;
    try {
        return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argvEntry);
    } catch {
        return false;
    }
}

// Only execute dispatch when run directly as a script, preventing side-effect exits when imported (e.g. in tests)
if (isMainModule(import.meta.url)) {
    run(process.argv.slice(2)).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`❌ supacloudctl 启动失败: ${message}`);
        process.exit(1);
    });
}

import { readFileSync } from "node:fs";
import type { JWK } from "jose";
import { config } from "../config";
import { sql, resolveDbName, resolveSlotName } from "../db";
import { revealProjectSecrets } from "../repositories/project-secret-at-rest";
import { getAuthRuntimeDescriptor } from "./auth-runtime.service";
import { buildRealtimeTenantPayload, normalizeRealtimeJwtJwks } from "./realtime-tenant-payload";
import {
    buildSharedProjectJwtVerificationMaterial,
    resolveProjectJwtVerificationMaterial,
} from "../utils/project-jwt";
/**
 * RealtimeService - Manages Supabase Realtime tenant registration
 * 
 * The official supabase/realtime container supports multi-tenancy natively
 * through its Tenant Management API. This service wraps that API to:
 *   - Register a tenant when a new project is created
 *   - Remove a tenant when a project is deleted
 *   - Update tenant config (e.g., on password rotation)
 *   - Health check
 */
import { logger } from "../utils/logger";
import { redactLoggedSecrets } from "./secret-log-redaction";

function loggedRealtimeError(text: string, tenantPassword = ""): string {
    return redactLoggedSecrets(text, [config.pgPassword, tenantPassword]);
}

// Determines whether error is a connection-level failure caused by container not ready (retryable), distinct from logic errors.
function isConnectionError(msg: string): boolean {
    return /Unable to connect|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|other side closed/i.test(msg);
}

const REALTIME_ADMIN_URL = config.realtimeAdminUrl;

function readEnvFileValue(filePath: string, key: string): string {
    try {
        const line = readFileSync(filePath, "utf8")
            .split(/\r?\n/)
            .find((candidate) => candidate.trimStart().startsWith(`${key}=`));
        if (!line) return "";
        const envEntry = line.slice(line.indexOf("=") + 1).trim();
        return ((envEntry.startsWith('"') && envEntry.endsWith('"')) || (envEntry.startsWith("'") && envEntry.endsWith("'")))
            ? envEntry.slice(1, -1)
            : envEntry;
    } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
            return "";
        }
        throw error;
    }
}

export function assertRealtimeSecretAlignment(input: {
    canonicalSecret: string;
    configuredApiSecret?: string;
    containerApiSecret?: string;
    requireContainerApiSecret?: boolean;
}): void {
    const {
        canonicalSecret,
        configuredApiSecret = "",
        containerApiSecret = "",
        requireContainerApiSecret = false,
    } = input;
    if (!canonicalSecret) {
        throw new Error("Realtime canonical JWT secret is missing");
    }
    if (requireContainerApiSecret && !containerApiSecret.trim()) {
        throw new Error("Realtime container API JWT secret is missing");
    }
    if (configuredApiSecret && configuredApiSecret !== canonicalSecret) {
        throw new Error("Realtime API secret does not match the canonical JWT secret");
    }
    if (containerApiSecret && containerApiSecret !== canonicalSecret) {
        throw new Error("Realtime container API JWT secret does not match the canonical JWT secret");
    }
}

export function validateRealtimeSecretConfiguration(
    containerEnvFile = config.realtimeContainerEnvFile,
    engine = config.realtimeEngine,
): void {
    const containerApiSecret = readEnvFileValue(containerEnvFile, "API_JWT_SECRET");
    assertRealtimeSecretAlignment({
        canonicalSecret: config.jwtSecret,
        configuredApiSecret: config.realtimeApiSecret,
        containerApiSecret,
        // The Elixir container is the explicit rollback. The Rust gateway does not read this file.
        requireContainerApiSecret: engine === "container",
    });
}

const REALTIME_API_SECRET = config.jwtSecret;
if (!REALTIME_API_SECRET) {
    logger.error("FATAL: REALTIME_API_SECRET or JWT_SECRET must be set for RealtimeService.");
}

/**
 * Host stored on a Realtime tenant.
 *
 * `SUPACLOUD_REALTIME_ENGINE=container` is the Elixir rollback. That process
 * joins the Actions service network, where Postgres is named `postgres`.
 * The default Rust gateway runs on the same host as Management API and uses
 * the published database address (`PG_HOST`, `127.0.0.1` in CI).
 */
export function realtimeDatabaseHost(input: {
    ci: boolean;
    engine: string;
    pgHost: string;
}): string {
    if (input.ci && input.engine === "container") return "postgres";
    return input.pgHost;
}

const PG_HOST = realtimeDatabaseHost({
    ci: Boolean(process.env["CI"] || process.env["GITHUB_ACTIONS"]),
    engine: config.realtimeEngine,
    pgHost: config.pgHost,
});
const PG_PORT = String(config.pgPort);

const SAFE_PG_IDENTIFIER_PATTERN = /^[A-Za-z0-9_]+$/;

/**
 * Parse a PostgreSQL `GUC_LIST_INPUT | GUC_LIST_QUOTE` setting value
 * (such as `output_plugin_libraries` in `pg_settings`).
 *
 * Double-quoted elements preserve embedded commas as a single identifier, so a
 * misquoted `ALTER SYSTEM SET output_plugin_libraries = 'pgoutput, test_decoding, wal2json'`
 * yields `["pgoutput, test_decoding, wal2json"]` rather than enabling `wal2json`.
 */
export function parsePostgresGucIdentifierList(
    raw: string | null | undefined,
): string[] {
    if (typeof raw !== "string" || raw.length === 0) return [];
    const items: string[] = [];
    let index = 0;

    while (index < raw.length) {
        while (index < raw.length) {
            const ch = raw[index];
            if (ch === "," || ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
                index += 1;
            } else {
                break;
            }
        }
        if (index >= raw.length) break;

        if (raw[index] === '"') {
            index += 1;
            let token = "";
            let closed = false;
            while (index < raw.length) {
                const ch = raw[index];
                if (ch === '"') {
                    if (raw[index + 1] === '"') {
                        token += '"';
                        index += 2;
                        continue;
                    }
                    index += 1;
                    closed = true;
                    break;
                }
                token += ch;
                index += 1;
            }
            let malformed = false;
            while (index < raw.length) {
                const ch = raw[index];
                if (ch === "," || ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
                    break;
                }
                malformed = true;
                index += 1;
            }
            if (!closed || malformed) {
                token = `"${token}`;
            }
            if (token.length > 0) items.push(token);
        } else {
            const start = index;
            while (index < raw.length) {
                const ch = raw[index];
                if (ch === "," || ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
                    break;
                }
                index += 1;
            }
            const token = raw.slice(start, index).trim();
            if (token.length > 0) items.push(token);
        }
    }

    return items;
}

export function buildAllowedOutputPluginLibrariesSqlLiterals(
    existingSetting: string | null | undefined,
): string {
    const parsed = parsePostgresGucIdentifierList(existingSetting).filter((entry) =>
        SAFE_PG_IDENTIFIER_PATTERN.test(entry),
    );
    const ordered: string[] = [];
    for (const plugin of parsed) {
        if (!ordered.includes(plugin)) {
            ordered.push(plugin);
        }
    }
    if (!ordered.includes("wal2json")) {
        ordered.push("wal2json");
    }
    return ordered.map((plugin) => `'${plugin}'`).join(", ");
}

export function resolveRealtimeProjectJwtJwks(input: {
    projectRef: string;
    jwtSecret: string;
    projectConfig: unknown;
    ownerProjectRef?: string | null;
    ownerConfig?: unknown;
}): { keys: JWK[] } | null {
    const ownerRef =
        input.ownerProjectRef !== undefined
            ? (input.ownerProjectRef?.trim() || null)
            : getAuthRuntimeDescriptor(input.projectRef).owner_project_ref;

    if (ownerRef && ownerRef !== input.projectRef) {
        if (input.ownerConfig === undefined || input.ownerConfig === null) {
            throw new Error(`Shared-auth owner configuration is unavailable for ${ownerRef}`);
        }
        const material = buildSharedProjectJwtVerificationMaterial({
            projectJwtSecret: input.jwtSecret,
            projectConfig: input.projectConfig,
            ownerConfig: input.ownerConfig,
        });
        if (!normalizeRealtimeJwtJwks(material.jwtJwks)) {
            throw new Error(
                `Shared-auth owner ${ownerRef} has no public verification key with a kid`,
            );
        }
        return material.jwtJwks;
    }

    return resolveProjectJwtVerificationMaterial(
        input.projectConfig,
        input.jwtSecret,
    ).jwtJwks;
}

interface RealtimeTenantConfig {
    projectRef: string;
    dbName: string;
    dbUser?: string;
    dbPassword: string;
    jwtSecret: string;
    projectConfig?: unknown;
    jwtJwks?: unknown;
}

export interface RealtimeTenantProjectRow {
    ref: string;
    db_name: string | null;
    db_user?: string | null;
    db_password: string | null;
    db_password_encrypted?: string | null;
    jwt_secret: string | null;
    jwt_secret_encrypted?: string | null;
    config?: unknown;
    status?: string | null;
}

export interface RealtimeTenantReconcileReport {
    total: number;
    created: number;
    updated: number;
    skipped: number;
    gatewayReachable: boolean;
    failed: Array<{ ref: string; error: string }>;
}

export interface RealtimeTenantReconcileOptions {
    onlyMissing?: boolean;
    waitForReady?: boolean;
    loadProjects?: () => Promise<RealtimeTenantProjectRow[]>;
    resolveDbNameFn?: (ref: string) => Promise<string>;
}

export interface RealtimeCdcSqlAdapter {
    readWalLevel(): Promise<string>;
    readOutputPluginLibraries(): Promise<{ supported: boolean; setting: string | null }>;
    readSupabaseAdminRole(): Promise<{ exists: boolean; hasReplication: boolean }>;
    createSupabaseAdminRole(password: string): Promise<void>;
    grantSupabaseAdminReplication(): Promise<void>;
    setOutputPluginLibraries(sqlLiterals: string): Promise<void>;
}

const defaultCdcSqlAdapter: RealtimeCdcSqlAdapter = {
    async readWalLevel() {
        const walRows = await sql`SELECT setting FROM pg_settings WHERE name = 'wal_level' LIMIT 1`;
        return String(walRows[0]?.setting || "unknown");
    },
    async readOutputPluginLibraries() {
        const rows = await sql`SELECT setting FROM pg_settings WHERE name = 'output_plugin_libraries' LIMIT 1`;
        if (rows.length === 0) {
            return { supported: false, setting: null };
        }
        return { supported: true, setting: String(rows[0]?.setting ?? "") };
    },
    async readSupabaseAdminRole() {
        const roleRows = await sql`
          SELECT rolname, rolreplication
          FROM pg_roles
          WHERE rolname = 'supabase_admin'
          LIMIT 1
        `;
        return {
            exists: roleRows.length > 0,
            hasReplication: Boolean(roleRows[0]?.rolreplication),
        };
    },
    async createSupabaseAdminRole(password: string) {
        await sql`CREATE ROLE supabase_admin LOGIN BYPASSRLS REPLICATION PASSWORD ${password}`;
    },
    async grantSupabaseAdminReplication() {
        await sql`ALTER ROLE supabase_admin WITH REPLICATION`;
    },
    async setOutputPluginLibraries(sqlLiterals: string) {
        await sql.unsafe(`ALTER SYSTEM SET output_plugin_libraries = ${sqlLiterals}`);
        const reloadRows = await sql<Array<{ ok?: boolean }>>`SELECT pg_reload_conf() AS ok`;
        if (!reloadRows[0]?.ok) {
            throw new Error("pg_reload_conf() did not reload the PostgreSQL configuration");
        }
    },
};

export interface RealtimeCdcPrerequisites {
    ok: boolean;
    walLevel: string;
    outputPluginLibraries: string | null;
    supabaseAdminExists: boolean;
    supabaseAdminHasReplication: boolean;
    checks: {
        walLevelLogical: boolean;
        wal2jsonOutputPluginAllowed: boolean;
        roleExists: boolean;
        roleReplication: boolean;
    };
    messages: string[];
}

export class RealtimeService {
    private readonly adminUrl: string;
    private readonly apiSecret: string;

    constructor() {
        this.adminUrl = REALTIME_ADMIN_URL;
        this.apiSecret = REALTIME_API_SECRET as string; // Assert string since it's checked above
    }

    /**
     * Generate HS256 JWT for Realtime Admin API authentication.
     * The Realtime container verifies tokens signed with API_JWT_SECRET.
     */
    private async signJwt(): Promise<string> {
        const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
        const now = Math.floor(Date.now() / 1000);
        const payload = Buffer.from(JSON.stringify({
            iss: "supabase",
            role: "supabase_admin",
            iat: now,
            exp: now + 3600,
        })).toString("base64url");

        const { createHmac } = await import("crypto");
        const signature = createHmac("sha256", this.apiSecret)
            .update(`${header}.${payload}`)
            .digest("base64url");

        return `${header}.${payload}.${signature}`;
    }

    private async authHeaders(): Promise<Record<string, string>> {
        const jwt = await this.signJwt();
        return {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${jwt}`,
        };
    }

    private async authoritativeTenantPayload(tenantConfig: RealtimeTenantConfig) {
        const globalConfig = (await import("../config")).config;
        const resolvedJwks =
            tenantConfig.jwtJwks !== undefined
                ? tenantConfig.jwtJwks
                : tenantConfig.projectConfig !== undefined
                    ? resolveProjectJwtVerificationMaterial(
                        tenantConfig.projectConfig,
                        tenantConfig.jwtSecret,
                    ).jwtJwks
                    : undefined;
        return buildRealtimeTenantPayload({
            projectRef: tenantConfig.projectRef,
            dbHost: PG_HOST,
            dbPort: PG_PORT,
            dbName: tenantConfig.dbName,
            adminDbPassword: globalConfig.pgPassword || tenantConfig.dbPassword || "postgres",
            jwtSecret: tenantConfig.jwtSecret,
            jwtJwks: resolvedJwks,
            slotName: resolveSlotName(tenantConfig.projectRef),
        });
    }

    /**
     * Register a new tenant with the Realtime server.
     * Called during project provisioning.
     *
     * Realtime containers (especially during CI cold starts) can take longer to get ready, so
     * provision_realtime may execute before the container is ready. Perform bounded retries on
     * connection-level failures (fetch throws) while waiting for container startup; HTTP response-level
     * errors (4xx/5xx, excluding 409) are not retried, as they are logic errors that must fail fast.
     */
    async registerTenant(config: RealtimeTenantConfig, options: { signal?: AbortSignal } = {}): Promise<boolean> {
        const tenantPayload = await this.authoritativeTenantPayload(config);
        // CI cold start Realtime containers often require ~20-40s before accepting connections; provide sufficient retry window.
        const MAX_ATTEMPTS = Number(process.env["REALTIME_REGISTER_MAX_ATTEMPTS"] || 12);
        const BACKOFF_MS = Number(process.env["REALTIME_REGISTER_BACKOFF_MS"] || 3000);
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            if (options.signal?.aborted) return false;
            try {
                const res = await fetch(`${this.adminUrl}/api/tenants`, {
                    method: "POST",
                    headers: await this.authHeaders(),
                    body: JSON.stringify(tenantPayload),
                    ...(options.signal === undefined ? {} : { signal: options.signal }),
                });

                if (res.ok || res.status === 409) {
                    // 409 = tenant already exists, that's fine
                    logger.info(`[Realtime] Tenant registered: ${config.projectRef}`);
                    return true;
                }

                const errText = await res.text();
                logger.error(`[Realtime] Failed to register tenant ${config.projectRef}:`, {
                    status: res.status,
                    error: loggedRealtimeError(errText, config.dbPassword),
                });
                return false;
            } catch (err: unknown) {
                if (options.signal?.aborted) return false;
                const msg = err instanceof Error ? err.message : String(err);
                // Connection-level failure (container not ready): retry instead of immediately failing, avoiding CI race conditions.
                if (attempt < MAX_ATTEMPTS && isConnectionError(msg)) {
                    logger.warn(`[Realtime] Registration deferred for ${config.projectRef} (container not ready, attempt ${attempt}/${MAX_ATTEMPTS}):`, { error: msg });
                    await new Promise((r) => setTimeout(r, BACKOFF_MS));
                    continue;
                }
                logger.error(`[Realtime] Registration error for ${config.projectRef}:`, { error: msg });
                return false;
            }
        }
        return false;
    }

    /**
     * Get a registered tenant from the Realtime server.
     * Returns true if the tenant exists and is healthy.
     */
    async getTenant(projectRef: string): Promise<boolean> {
        try {
            const res = await fetch(`${this.adminUrl}/api/tenants/${projectRef}`, {
                method: "GET",
                headers: await this.authHeaders(),
            });
            return res.ok;
        } catch {
            return false;
        }
    }

    /**
     * Remove a tenant from the Realtime server.
     * Called during project deletion.
     */
    async removeTenant(projectRef: string): Promise<boolean> {
        try {
            const res = await fetch(`${this.adminUrl}/api/tenants/${projectRef}`, {
                method: "DELETE",
                headers: await this.authHeaders(),
            });

            if (res.ok || res.status === 404) {
                logger.info(`[Realtime] Tenant removed: ${projectRef}`);
                return true;
            }

            const errText = await res.text();
            logger.error(`[Realtime] Failed to remove tenant ${projectRef}:`, {
                status: res.status,
                error: loggedRealtimeError(errText),
            });
            return false;
        } catch (err: unknown) {
            logger.error(`[Realtime] Removal error for ${projectRef}:`, { error: err instanceof Error ? err.message : String(err) });
            return false;
        }
    }

    /**
     * Update tenant configuration (e.g., after password rotation).
     */
    async updateTenant(config: RealtimeTenantConfig, options: { signal?: AbortSignal } = {}): Promise<boolean> {
        if (options.signal?.aborted) return false;
        const tenantPayload = await this.authoritativeTenantPayload(config);
        try {
            const res = await fetch(`${this.adminUrl}/api/tenants/${config.projectRef}`, {
                method: "PUT",
                headers: await this.authHeaders(),
                body: JSON.stringify(tenantPayload),
                ...(options.signal === undefined ? {} : { signal: options.signal }),
            });

            if (res.ok) {
                logger.info(`[Realtime] Tenant updated: ${config.projectRef}`);
                return true;
            }

            const errText = await res.text();
            logger.error(`[Realtime] Failed to update tenant ${config.projectRef}:`, {
                status: res.status,
                error: loggedRealtimeError(errText, config.dbPassword),
            });
            return false;
        } catch (err: unknown) {
            logger.error(`[Realtime] Update error for ${config.projectRef}:`, { error: err instanceof Error ? err.message : String(err) });
            return false;
        }
    }

    /**
     * Health check for the Realtime service.
     */
    async healthCheck(): Promise<{ healthy: boolean; tenants?: number }> {
        try {
            const res = await fetch(`${this.adminUrl}/api/tenants`, {
                headers: await this.authHeaders(),
            });
            if (res.ok) {
                const data = await res.json() as unknown[];
                return { healthy: true, tenants: Array.isArray(data) ? data.length : 0 };
            }
            return { healthy: false };
        } catch (err: unknown) {
            logger.debug("[Realtime] Health check failed:", (err instanceof Error ? err.message : String(err)));
            return { healthy: false };
        }
    }

    /**
     * List currently registered tenant identifiers from the Realtime Admin API.
     * Supports both top-level JSON arrays (native Rust gateway) and `{ data: [...] }` envelopes.
     */
    async listRegisteredTenantIds(): Promise<Set<string> | null> {
        try {
            const res = await fetch(`${this.adminUrl}/api/tenants`, {
                method: "GET",
                headers: await this.authHeaders(),
            });
            if (!res.ok) return null;
            const payload: unknown = await res.json();
            const entries: unknown[] | null = Array.isArray(payload)
                ? payload
                : payload && typeof payload === "object" && "data" in payload && Array.isArray((payload as { data?: unknown }).data)
                    ? ((payload as { data: unknown[] }).data)
                    : null;
            if (!entries) return null;

            const ids = new Set<string>();
            for (const item of entries) {
                if (!item || typeof item !== "object") continue;
                const record = item as Record<string, unknown>;
                const candidate =
                    typeof record["external_id"] === "string" && record["external_id"].trim()
                        ? record["external_id"].trim()
                        : typeof record["id"] === "string" && record["id"].trim()
                            ? record["id"].trim()
                            : "";
                if (candidate) ids.add(candidate);
            }
            return ids;
        } catch {
            return null;
        }
    }

    private async waitForAdminReady(): Promise<Set<string> | null> {
        const readPositive = (raw: string | undefined, fallback: number): number => {
            const parsed = Number(raw);
            return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
        };
        const maxAttempts = Math.max(
            1,
            readPositive(process.env["REALTIME_RECONCILE_READY_MAX_ATTEMPTS"], 25),
        );
        const intervalMs = Math.max(
            1,
            readPositive(process.env["REALTIME_RECONCILE_READY_INTERVAL_MS"], 200),
        );
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            const ids = await this.listRegisteredTenantIds();
            if (ids !== null) return ids;
            if (attempt < maxAttempts) {
                await new Promise((resolve) => setTimeout(resolve, intervalMs));
            }
        }
        return null;
    }

    /**
     * Reconcile active control-plane projects into the Realtime tenant registry.
     * Used at Management API startup, systemd `ExecStartPost`, platform service restarts,
     * and periodic health checks so in-memory `TenantRegistry` resets self-heal automatically.
     */
    async reconcileTenants(
        options: RealtimeTenantReconcileOptions = {},
    ): Promise<RealtimeTenantReconcileReport> {
        const initialRegisteredIds = options.waitForReady
            ? await this.waitForAdminReady()
            : options.onlyMissing
                ? await this.listRegisteredTenantIds()
                : null;

        if ((options.onlyMissing || options.waitForReady) && initialRegisteredIds === null) {
            return {
                total: 0,
                created: 0,
                updated: 0,
                skipped: 0,
                gatewayReachable: false,
                failed: [],
            };
        }

        const loadProjectsSql = sql<RealtimeTenantProjectRow[]>`
            SELECT ref, db_name, db_user, db_password, db_password_encrypted,
                   jwt_secret, jwt_secret_encrypted, config, status
            FROM projects
            WHERE deleted_at IS NULL
              AND (status IS NULL OR lower(status) = 'active')
            ORDER BY ref
        `;
        const rawRows = options.loadProjects ? await options.loadProjects() : await loadProjectsSql;
        const eligibleRows = rawRows.filter((row) =>
            row.status === undefined ||
            row.status === null ||
            String(row.status).toLowerCase() === "active",
        );

        const ownerRef = config.authRuntimeOwnerRef.trim() || null;
        let ownerConfig: unknown = eligibleRows.find((project) => project.ref === ownerRef)?.config;
        if (ownerRef && ownerConfig === undefined && !options.loadProjects) {
            const ownerRows = await sql<Array<{ config?: unknown }>>`
                SELECT config
                FROM projects
                WHERE ref = ${ownerRef}
                  AND deleted_at IS NULL
                  AND (status IS NULL OR lower(status) = 'active')
                LIMIT 1
            `;
            ownerConfig = ownerRows[0]?.config;
        }

        const resolveDb = options.resolveDbNameFn ?? resolveDbName;
        let created = 0;
        let updated = 0;
        let skipped = 0;
        const failed: Array<{ ref: string; error: string }> = [];

        for (const rawProject of eligibleRows) {
            if (options.onlyMissing && initialRegisteredIds?.has(rawProject.ref)) {
                skipped += 1;
                continue;
            }

            let tenantPassword = "";
            try {
                // Re-read each project in production so a slow reconciliation cannot
                // resurrect a deleted project or restore rotated credentials.
                let currentRaw = rawProject;
                if (!options.loadProjects) {
                    const freshRows = await sql<RealtimeTenantProjectRow[]>`
                        SELECT ref, db_name, db_user, db_password, db_password_encrypted,
                               jwt_secret, jwt_secret_encrypted, config, status
                        FROM projects
                        WHERE ref = ${rawProject.ref}
                          AND deleted_at IS NULL
                          AND (status IS NULL OR lower(status) = 'active')
                        LIMIT 1
                    `;
                    const freshProject = freshRows[0];
                    if (!freshProject) {
                        skipped += 1;
                        continue;
                    }
                    currentRaw = freshProject;
                }

                const project = revealProjectSecrets(currentRaw);
                const dbName = project.db_name || (await resolveDb(project.ref));
                const dbPassword = config.pgPassword || project.db_password || "";
                const jwtSecret = project.jwt_secret || "";
                tenantPassword = project.db_password || "";
                if (!dbPassword || !jwtSecret) {
                    failed.push({
                        ref: project.ref,
                        error: "missing credentials (db_password/jwt_secret)",
                    });
                    continue;
                }

                let projectOwnerConfig = ownerConfig;
                if (ownerRef && ownerRef !== project.ref && !options.loadProjects) {
                    const freshOwnerRows = await sql<Array<{ config?: unknown }>>`
                        SELECT config
                        FROM projects
                        WHERE ref = ${ownerRef}
                          AND deleted_at IS NULL
                          AND (status IS NULL OR lower(status) = 'active')
                        LIMIT 1
                    `;
                    projectOwnerConfig = freshOwnerRows[0]?.config;
                }

                const jwtJwks = resolveRealtimeProjectJwtJwks({
                    projectRef: project.ref,
                    jwtSecret,
                    projectConfig: project.config,
                    ownerProjectRef: ownerRef,
                    ownerConfig: projectOwnerConfig,
                });

                const tenantInput: RealtimeTenantConfig = {
                    projectRef: project.ref,
                    dbName,
                    dbPassword,
                    jwtSecret,
                    jwtJwks,
                };

                if (options.onlyMissing) {
                    const ok = await this.registerTenant(tenantInput);
                    if (ok) {
                        created += 1;
                    } else {
                        failed.push({ ref: project.ref, error: "registerTenant failed" });
                    }
                    continue;
                }

                const exists = initialRegisteredIds
                    ? initialRegisteredIds.has(project.ref)
                    : await this.getTenant(project.ref);
                if (exists) {
                    const ok = await this.updateTenant(tenantInput);
                    if (ok) {
                        updated += 1;
                    } else {
                        failed.push({ ref: project.ref, error: "updateTenant failed" });
                    }
                } else {
                    const ok = await this.registerTenant(tenantInput);
                    if (ok) {
                        created += 1;
                    } else {
                        failed.push({ ref: project.ref, error: "registerTenant failed" });
                    }
                }
            } catch (err: unknown) {
                const rawMsg = err instanceof Error ? err.message : String(err);
                failed.push({
                    ref: rawProject.ref,
                    error: loggedRealtimeError(rawMsg, tenantPassword),
                });
            }
        }

        return {
            total: eligibleRows.length,
            created,
            updated,
            skipped,
            gatewayReachable: true,
            failed,
        };
    }

    /**
     * Check Postgres prerequisites required by official Realtime CDC:
     * 1) wal_level must be logical
     * 2) PostgreSQL 18+ output_plugin_libraries must allow wal2json as a distinct entry
     * 3) supabase_admin role must exist
     * 4) supabase_admin must have REPLICATION attribute
     */
    async checkCdcPrerequisites(
        adapter: RealtimeCdcSqlAdapter = defaultCdcSqlAdapter,
    ): Promise<RealtimeCdcPrerequisites> {
        const messages: string[] = [];
        try {
            const [walLevel, outputPlugins, role] = await Promise.all([
                adapter.readWalLevel(),
                adapter.readOutputPluginLibraries(),
                adapter.readSupabaseAdminRole(),
            ]);

            const walLevelLogical = walLevel === "logical";
            const wal2jsonOutputPluginAllowed = outputPlugins.supported
                ? parsePostgresGucIdentifierList(outputPlugins.setting).includes("wal2json")
                : true;
            const roleExists = role.exists;
            const roleReplication = role.hasReplication;
            const ok =
                walLevelLogical &&
                wal2jsonOutputPluginAllowed &&
                roleExists &&
                roleReplication;

            if (!walLevelLogical) messages.push(`wal_level is '${walLevel}', expected 'logical'`);
            if (!wal2jsonOutputPluginAllowed) {
                messages.push(
                    `output_plugin_libraries is '${outputPlugins.setting ?? ""}', expected distinct 'wal2json' entry`,
                );
            }
            if (!roleExists) messages.push("role 'supabase_admin' does not exist");
            if (roleExists && !roleReplication) messages.push("role 'supabase_admin' is missing REPLICATION");
            if (ok) messages.push("Realtime CDC prerequisites are satisfied");

            return {
                ok,
                walLevel,
                outputPluginLibraries: outputPlugins.supported ? (outputPlugins.setting ?? "") : null,
                supabaseAdminExists: roleExists,
                supabaseAdminHasReplication: roleReplication,
                checks: {
                    walLevelLogical,
                    wal2jsonOutputPluginAllowed,
                    roleExists,
                    roleReplication,
                },
                messages,
            };
        } catch (err: unknown) {
            return {
                ok: false,
                walLevel: "unknown",
                outputPluginLibraries: null,
                supabaseAdminExists: false,
                supabaseAdminHasReplication: false,
                checks: {
                    walLevelLogical: false,
                    wal2jsonOutputPluginAllowed: false,
                    roleExists: false,
                    roleReplication: false,
                },
                messages: [`Failed to check prerequisites: ${err instanceof Error ? err.message : String(err)}`],
            };
        }
    }

    /**
     * Ensure supabase_admin exists with REPLICATION and PostgreSQL 18+ output_plugin_libraries
     * allowlists wal2json as a distinct plugin identifier.
     * Note: wal_level=logical requires a PostgreSQL restart and is configured via postgresql.conf / Patroni DCS.
     */
    async ensureSupabaseAdminReplication(
        adapter: RealtimeCdcSqlAdapter = defaultCdcSqlAdapter,
    ): Promise<{ success: boolean; changed: boolean; error?: string }> {
        let changed = false;
        try {
            const [roleBefore, outputPlugins] = await Promise.all([
                adapter.readSupabaseAdminRole(),
                adapter.readOutputPluginLibraries(),
            ]);

            if (!roleBefore.exists) {
                const { config: globalConfig } = await import("../config");
                const password = globalConfig.pgPassword || "postgres";
                await adapter.createSupabaseAdminRole(password);
                changed = true;
            } else if (!roleBefore.hasReplication) {
                await adapter.grantSupabaseAdminReplication();
                changed = true;
            }

            if (
                outputPlugins.supported &&
                !parsePostgresGucIdentifierList(outputPlugins.setting).includes("wal2json")
            ) {
                const literals = buildAllowedOutputPluginLibrariesSqlLiterals(
                    outputPlugins.setting,
                );
                await adapter.setOutputPluginLibraries(literals);
                changed = true;
                let effectiveAllowed = false;
                for (let attempt = 0; attempt < 5; attempt += 1) {
                    const effective = await adapter.readOutputPluginLibraries();
                    if (effective.supported && parsePostgresGucIdentifierList(effective.setting).includes("wal2json")) {
                        effectiveAllowed = true;
                        break;
                    }
                    if (attempt < 4) {
                        await new Promise((resolve) => setTimeout(resolve, 20));
                    }
                }
                if (!effectiveAllowed) {
                    return {
                        success: false,
                        changed,
                        error: "output_plugin_libraries reload did not enable wal2json",
                    };
                }
            }

            return { success: true, changed };
        } catch (err: unknown) {
            return {
                success: false,
                changed,
                error: redactLoggedSecrets(
                    err instanceof Error ? err.message : String(err),
                    [config.pgPassword],
                ),
            };
        }
    }
}

export const realtimeService = new RealtimeService();

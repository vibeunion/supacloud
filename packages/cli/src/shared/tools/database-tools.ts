/**
 * Database — Compound tool (18→1)
 * SQL execution, schema introspection, RLS, migrations, stats
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { Type } from "typebox";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import {
    readDeliveryMigrationArchive, buildDeliveryMigrationPlan as deliveryMigrationPlan, type DeliveryMigrationArchive,
} from "@supacloud/delivery";
import { planMigrationRebase, rebaseMigrations } from "@supacloud/db";
import { projectRefPathSegment } from "../project-ref";
import { optional, stringEnum, withDescription } from "../schema";
import type { HttpResult, HttpTransport } from "../transports/http";
import { registerTool, type ToolServer } from "../tool-server";
import { releaseControlFailure, releaseControlMutationFailure } from "./release-control-response";
import { analyzeMigrationFiles, formatMigrationRiskReport } from "./migration-risk";
import { createMigrationImportPlan, writeMigrationImportPlan } from "./migration-import";

export interface DatabaseToolsConfig {
    localOnly?: boolean;
    readOnly?: boolean;
    projectRef?: string;
}

const MAX_MIGRATION_VERSION = 9_223_372_036_854_775_807n;
const FALLBACK_MIGRATION_VERSION_BASE = 8_000_000_000_000_000_000n;
const FALLBACK_MIGRATION_VERSION_RANGE = 1_000_000_000_000_000_000n;
const FALLBACK_MIGRATION_VERSION_LIMIT = FALLBACK_MIGRATION_VERSION_BASE + FALLBACK_MIGRATION_VERSION_RANGE;
const MAX_MIGRATION_INVENTORY_BYTES = 64 * 1024 * 1024;
const GENERIC_MIGRATION_NAMES = new Set(["cli_push"]);

interface MigrationFile {
    file: string;
    name: string;
    version: string;
    sql: string;
    rawBytes: Uint8Array;
}

interface MigrationInventoryEntry {
    version: string;
    name: string | null;
    statements: string[];
    statement_count: number;
    checksum: string;
    applied_at: string | null;
}

interface DatabaseToolResponse {
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
}

function isMigrationInventoryVersion(version: unknown): version is string {
    if (typeof version !== "string" || !/^\d{1,19}$/.test(version)) return false;
    const numericVersion = BigInt(version);
    return numericVersion >= 1n
        && numericVersion <= MAX_MIGRATION_VERSION
        && numericVersion.toString() === version;
}

function isMigrationInventoryName(name: unknown): name is string | null {
    return name === null
        || (typeof name === "string" && name.length <= 255 && name.length > 0 && name.trim() === name);
}

function isMigrationInventoryStatements(statements: unknown): statements is string[] {
    return Array.isArray(statements) && statements.every((statement) =>
        typeof statement === "string"
        && statement.length > 0
        && statement.trim() === statement
        && !statement.includes("\r")
    );
}

function isMigrationInventoryAppliedAt(appliedAt: unknown): appliedAt is string | null {
    return appliedAt === null
        || (typeof appliedAt === "string"
            && appliedAt.trim() === appliedAt
            && appliedAt.length > 0
            && !Number.isNaN(Date.parse(appliedAt)));
}

function migrationInventoryChecksum(entry: Pick<MigrationInventoryEntry, "version" | "name" | "statements">): string {
    return createHash("sha256").update(JSON.stringify({
        version: entry.version,
        name: entry.name,
        statements: entry.statements,
    })).digest("hex");
}

function migrationInventoryEntry(rawEntry: unknown): MigrationInventoryEntry | null {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return null;
    const entry = rawEntry as Record<string, unknown>;
    if (!isMigrationInventoryVersion(entry["version"])) return null;
    if (!isMigrationInventoryName(entry["name"])) return null;
    if (!isMigrationInventoryStatements(entry["statements"])) return null;
    if (typeof entry["statement_count"] !== "number" || !Number.isInteger(entry["statement_count"])) return null;
    if (entry["statement_count"] !== entry["statements"].length) return null;
    if (typeof entry["checksum"] !== "string" || !/^[0-9a-f]{64}$/.test(entry["checksum"])) return null;
    if (!isMigrationInventoryAppliedAt(entry["applied_at"])) return null;
    const migration: MigrationInventoryEntry = {
        version: entry["version"],
        name: entry["name"],
        statements: entry["statements"],
        statement_count: entry["statement_count"],
        checksum: entry["checksum"],
        applied_at: entry["applied_at"],
    };
    return migration.checksum === migrationInventoryChecksum(migration) ? migration : null;
}

function compareMigrationInventoryEntries(left: MigrationInventoryEntry, right: MigrationInventoryEntry): number {
    const leftVersion = BigInt(left.version);
    const rightVersion = BigInt(right.version);
    if (leftVersion === rightVersion) return 0;
    return leftVersion < rightVersion ? -1 : 1;
}

function migrationInventory(payload: unknown): MigrationInventoryEntry[] | null {
    if (!Array.isArray(payload)) return null;
    const inventory: MigrationInventoryEntry[] = [];
    const versions = new Set<string>();
    for (const rawEntry of payload) {
        const entry = migrationInventoryEntry(rawEntry);
        if (!entry) return null;
        if (versions.has(entry.version)) return null;
        versions.add(entry.version);
        inventory.push(entry);
    }
    return inventory.sort(compareMigrationInventoryEntries);
}

function migrationInventoryPath(ref: unknown): string {
    return `/v1/projects/${projectRefPathSegment(ref, "migration_inventory")}/database/migrations`;
}

function migrationInventoryFailure(code: "HTTP_ERROR" | "INVALID_RESPONSE", httpStatus: number | null): DatabaseToolResponse {
    return {
        isError: true,
        content: [{
            type: "text",
            text: JSON.stringify({
                ok: false,
                operation: "database.migration_inventory",
                error: { code, http_status: httpStatus },
            }, null, 2),
        }],
    };
}

function migrationInventoryResponse(response: HttpResult<unknown>): DatabaseToolResponse {
    if (!response.ok) {
        return migrationInventoryFailure("HTTP_ERROR", response.transportError ? null : response.status);
    }
    const inventory = migrationInventory(response.data);
    if (!inventory) return migrationInventoryFailure("INVALID_RESPONSE", response.status);
    return { content: [{ type: "text", text: JSON.stringify(inventory, null, 2) }] };
}

function readMigrationFile(dir: string, file: string): MigrationFile {
    const rawBytes = readFileSync(join(dir, file));
    return {
        file,
        name: basename(file, ".sql"),
        version: migrationVersionFromFilename(file),
        sql: Buffer.from(rawBytes).toString("utf8"),
        rawBytes,
    };
}

export function migrationVersionFromFilename(file: string): string {
    const match = basename(file).match(/^(\d{8,20})[_-]/);
    if (match) {
        const versionText = match[1];
        if (versionText === undefined) throw new Error(`Invalid migration version in ${basename(file)}`);
        const version = BigInt(versionText);
        if (version < 1n || version > MAX_MIGRATION_VERSION) {
            throw new Error(`Invalid migration version '${versionText}' in ${basename(file)}: expected 1..${MAX_MIGRATION_VERSION}`);
        }
        if (version >= FALLBACK_MIGRATION_VERSION_BASE && version < FALLBACK_MIGRATION_VERSION_LIMIT) {
            throw new Error(`Invalid migration version '${versionText}' in ${basename(file)}: version range ${FALLBACK_MIGRATION_VERSION_BASE}..${FALLBACK_MIGRATION_VERSION_LIMIT - 1n} is reserved for non-timestamp migrations`);
        }
        return version.toString();
    }

    const digest = createHash("sha256").update(basename(file)).digest("hex");
    const offset = BigInt(`0x${digest}`) % FALLBACK_MIGRATION_VERSION_RANGE;
    return (FALLBACK_MIGRATION_VERSION_BASE + offset).toString();
}

function sortMigrationFiles(migrations: MigrationFile[]): MigrationFile[] {
    const sorted = [...migrations].sort((a, b) => {
        const versionA = BigInt(a.version);
        const versionB = BigInt(b.version);
        if (versionA < versionB) return -1;
        if (versionA > versionB) return 1;
        return a.file.localeCompare(b.file);
    });
    for (let i: number = 1; i < sorted.length; i += 1) {
        const previous = sorted[i - 1];
        const current = sorted[i];
        if (previous === undefined || current === undefined) continue;
        if (previous.version === current.version && (previous.file !== current.file || previous.name !== current.name)) {
            throw new Error(`Migration version collision for ${current.version}: ${previous.file} and ${current.file}`);
        }
    }
    return sorted;
}

type RemoteMigrationIdentity = { name: string | null; statements: unknown; version: string };
type MigrationPushPlan = { alreadyApplied: MigrationFile[]; pending: MigrationFile[] };
type MigrationReceiptExpectation = Pick<MigrationFile, "name" | "sql"> & { version?: string };
type BaselineReceipt = { marked: MigrationFile[]; concurrentlyAlreadyApplied: number };

function normalizedMigrationStatement(statement: string): string {
    return statement.replace(/\r\n?/g, "\n").trim();
}

function migrationRows(data: unknown): unknown[] {
    if (Array.isArray(data)) return data;
    if (data && typeof data === "object" && Array.isArray((data as { rows?: unknown }).rows)) {
        return (data as { rows: unknown[] }).rows;
    }
    throw new Error("Invalid remote migration inventory");
}

function migrationIdentity(row: unknown): RemoteMigrationIdentity {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
        throw new Error("Invalid remote migration identity");
    }
    const migration = row as Record<string, unknown>;
    if (!isMigrationInventoryVersion(migration["version"]) || !isMigrationInventoryName(migration["name"])) {
        throw new Error("Invalid remote migration identity");
    }
    return {
        version: migration["version"],
        name: migration["name"] !== null && GENERIC_MIGRATION_NAMES.has(migration["name"]) ? null : migration["name"],
        statements: migration["statements"],
    };
}

function historicalMigrationVersion(version: unknown): string | null {
    if (isMigrationInventoryVersion(version)) return version;
    if (typeof version !== "number" || !Number.isSafeInteger(version)) return null;
    const normalized = String(version);
    return isMigrationInventoryVersion(normalized) ? normalized : null;
}

function baselineMigrationIdentity(row: unknown): RemoteMigrationIdentity {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
        throw new Error("Invalid remote migration identity");
    }
    const migration = row as Record<string, unknown>;
    const version = historicalMigrationVersion(migration["version"]);
    if (!version || !isMigrationInventoryName(migration["name"])) {
        throw new Error("Invalid remote migration identity");
    }
    return {
        version,
        name: migration["name"] !== null && GENERIC_MIGRATION_NAMES.has(migration["name"]) ? null : migration["name"],
        statements: migration["statements"],
    };
}

function migrationIdentities(
    data: unknown,
    parseIdentity: (row: unknown) => RemoteMigrationIdentity,
): RemoteMigrationIdentity[] {
    const identities = migrationRows(data).map(parseIdentity);
    const versions = new Set<string>();
    const names = new Set<string>();
    for (const identity of identities) {
        if (versions.has(identity.version) || (identity.name !== null && names.has(identity.name))) {
            throw new Error("Invalid remote migration inventory");
        }
        versions.add(identity.version);
        if (identity.name !== null) names.add(identity.name);
    }
    return identities;
}

function singleRemoteStatement(remote: RemoteMigrationIdentity): string | null {
    return Array.isArray(remote.statements)
        && remote.statements.length === 1
        && typeof remote.statements[0] === "string"
        ? remote.statements[0]
        : null;
}

function exactIdentityIsApplied(local: MigrationFile, remote: RemoteMigrationIdentity): boolean {
    const statement = singleRemoteStatement(remote);
    if (statement === null) return false;
    if (statement === `baseline:${local.name}` || statement === `direct-apply:${local.name}`) return true;
    const rawChecksum = createHash("sha256").update(local.rawBytes).digest("hex");
    return statement === `sha256:${rawChecksum}` || statement.trim() === local.sql.trim();
}

function legacyIdentityIsApplied(local: MigrationFile, remote: RemoteMigrationIdentity): boolean {
    const statement = singleRemoteStatement(remote);
    return remote.name === local.name
        && remote.version !== local.version
        && statement !== null
        && statement.trim() === local.sql.trim();
}

function migrationIdentityConflict(local: MigrationFile): Error {
    return new Error(`Migration identity conflicts:\n- ${local.file} (${local.version}) conflicts with remote inventory`);
}

function migrationDisposition(
    local: MigrationFile,
    remoteMigrations: RemoteMigrationIdentity[],
): "applied" | "pending" {
    const sameVersion = remoteMigrations.filter((remote) => remote.version === local.version);
    const sameName = remoteMigrations.filter((remote) => remote.name === local.name);
    if (sameVersion.length > 1 || sameName.length > 1) throw migrationIdentityConflict(local);
    if (!sameVersion.length && !sameName.length) return "pending";
    if (sameVersion[0] && sameName[0] && sameVersion[0] !== sameName[0]) throw migrationIdentityConflict(local);
    const remote = sameVersion[0] ?? sameName[0]!;
    const versionIdentity = remote.version === local.version
        && (remote.name === local.name || remote.name === null);
    if (versionIdentity && exactIdentityIsApplied(local, remote)) return "applied";
    if (!sameVersion.length && legacyIdentityIsApplied(local, remote)) return "applied";
    throw migrationIdentityConflict(local);
}

function migrationPushPlan(data: unknown, migrationFiles: MigrationFile[]): MigrationPushPlan {
    return migrationPlan(data, migrationFiles, migrationIdentity);
}

function migrationBaselinePlan(data: unknown, migrationFiles: MigrationFile[]): MigrationPushPlan {
    return migrationPlan(data, migrationFiles, baselineMigrationIdentity);
}

function migrationPlan(
    data: unknown,
    migrationFiles: MigrationFile[],
    parseIdentity: (row: unknown) => RemoteMigrationIdentity,
): MigrationPushPlan {
    const remoteMigrations = migrationIdentities(data, parseIdentity);
    const plan: MigrationPushPlan = { alreadyApplied: [], pending: [] };
    for (const migration of migrationFiles) {
        const disposition = migrationDisposition(migration, remoteMigrations);
        plan[disposition === "applied" ? "alreadyApplied" : "pending"].push(migration);
    }
    return plan;
}

export interface LocalMigrationVersionCollision {
    version: string;
    files: string[];
}

export interface MigrationLedgerDriftEntry {
    file: string;
    version: string;
    local_name: string;
    local_checksum: string;
    remote_version: string;
    remote_name: string | null;
    remote_checksum: string;
    reason: "checksum_mismatch" | "name_mismatch" | "identity_split";
}

export interface RemoteOnlyMigrationEntry {
    version: string;
    name: string | null;
    checksum: string;
    applied_at: string | null;
}

export interface LocalMigrationSummaryEntry {
    file: string;
    version: string;
    name: string;
    local_checksum: string;
    remote_checksum?: string;
}

export interface MigrationLedgerReconciliation {
    ok: boolean;
    directory: string;
    local_total: number;
    remote_total: number | null;
    local_version_collisions: LocalMigrationVersionCollision[];
    checksum_drift: MigrationLedgerDriftEntry[];
    remote_only: RemoteOnlyMigrationEntry[];
    pending: LocalMigrationSummaryEntry[];
    already_applied: LocalMigrationSummaryEntry[];
}

interface NormalizedRemoteLedgerRow extends RemoteMigrationIdentity {
    rawName: string | null;
    checksum: string;
    applied_at: string | null;
}

function localMigrationChecksum(local: Pick<MigrationFile, "version" | "name" | "sql">): string {
    return migrationInventoryChecksum({
        version: local.version,
        name: local.name,
        statements: [normalizedMigrationStatement(local.sql)],
    });
}

function parseRemoteLedgerRows(payload: unknown): NormalizedRemoteLedgerRow[] {
    const rows = migrationRows(payload);
    const normalized: NormalizedRemoteLedgerRow[] = [];
    for (const rawRow of rows) {
        const record = recordPayload(rawRow);
        if (!record) throw new Error("Invalid remote migration inventory");
        const version = historicalMigrationVersion(record["version"]);
        if (!version || !isMigrationInventoryName(record["name"])) {
            throw new Error("Invalid remote migration identity");
        }
        const rawName = record["name"];
        const statements = Array.isArray(record["statements"])
            ? record["statements"]
                .filter((statement): statement is string => typeof statement === "string")
                .map((statement) => normalizedMigrationStatement(statement))
                .filter(Boolean)
            : [];
        const storedChecksum = typeof record["checksum"] === "string" && /^[0-9a-f]{64}$/.test(record["checksum"])
            ? record["checksum"]
            : null;
        const checksum = storedChecksum ?? migrationInventoryChecksum({
            version,
            name: rawName,
            statements,
        });
        const appliedAt = isMigrationInventoryAppliedAt(record["applied_at"]) ? record["applied_at"] : null;
        normalized.push({
            version,
            name: rawName !== null && GENERIC_MIGRATION_NAMES.has(rawName) ? null : rawName,
            rawName,
            statements,
            checksum,
            applied_at: appliedAt,
        });
    }
    return normalized.sort((left, right) => {
        const leftVersion = BigInt(left.version);
        const rightVersion = BigInt(right.version);
        return leftVersion < rightVersion ? -1 : leftVersion > rightVersion ? 1 : 0;
    });
}

export function inspectLocalMigrationDirectory(dir: string): {
    files: MigrationFile[];
    collisions: LocalMigrationVersionCollision[];
    nonCollidingFiles: MigrationFile[];
} {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
        return { files: [], collisions: [], nonCollidingFiles: [] };
    }
    const filenames = readdirSync(dir)
        .filter((file) => file.endsWith(".sql"))
        .sort();
    const loaded = filenames.map((file) => readMigrationFile(dir, file));
    const byVersion = new Map<string, MigrationFile[]>();
    for (const entry of loaded) {
        const group = byVersion.get(entry.version);
        if (group) group.push(entry);
        else byVersion.set(entry.version, [entry]);
    }
    const collisions: LocalMigrationVersionCollision[] = [];
    const collidingVersions = new Set<string>();
    for (const [version, group] of [...byVersion.entries()].sort((a, b) => (BigInt(a[0]) < BigInt(b[0]) ? -1 : 1))) {
        if (group.length > 1) {
            collidingVersions.add(version);
            collisions.push({
                version,
                files: group.map((item) => item.file),
            });
        }
    }
    const nonCollidingFiles = loaded
        .filter((item) => !collidingVersions.has(item.version))
        .sort((a, b) => (BigInt(a.version) < BigInt(b.version) ? -1 : BigInt(a.version) > BigInt(b.version) ? 1 : a.file.localeCompare(b.file)));
    return {
        files: loaded,
        collisions,
        nonCollidingFiles,
    };
}

export function reconcileMigrationDirectoryWithRemote(
    dir: string,
    remotePayload?: unknown,
): MigrationLedgerReconciliation {
    const local = inspectLocalMigrationDirectory(dir);
    if (remotePayload === undefined) {
        const pending = local.nonCollidingFiles.map((file) => ({
            file: file.file,
            version: file.version,
            name: file.name,
            local_checksum: localMigrationChecksum(file),
        }));
        return {
            ok: local.collisions.length === 0,
            directory: dir,
            local_total: local.files.length,
            remote_total: null,
            local_version_collisions: local.collisions,
            checksum_drift: [],
            remote_only: [],
            pending,
            already_applied: [],
        };
    }

    const remoteRows = parseRemoteLedgerRows(remotePayload);
    const matchedRemoteVersions = new Set<string>();
    const checksumDrift: MigrationLedgerDriftEntry[] = [];
    const pending: LocalMigrationSummaryEntry[] = [];
    const alreadyApplied: LocalMigrationSummaryEntry[] = [];

    for (const file of local.nonCollidingFiles) {
        const localChecksum = localMigrationChecksum(file);
        const sameVersion = remoteRows.filter((row) => row.version === file.version);
        const sameName = remoteRows.filter((row) => row.name !== null && row.name === file.name);

        if (sameVersion.length === 0 && sameName.length === 0) {
            pending.push({
                file: file.file,
                version: file.version,
                name: file.name,
                local_checksum: localChecksum,
            });
            continue;
        }

        if (sameVersion.length > 1 || sameName.length > 1 || (sameVersion[0] && sameName[0] && sameVersion[0].version !== sameName[0].version)) {
            const target = sameVersion[0] ?? sameName[0]!;
            matchedRemoteVersions.add(target.version);
            if (sameName[0]) matchedRemoteVersions.add(sameName[0].version);
            checksumDrift.push({
                file: file.file,
                version: file.version,
                local_name: file.name,
                local_checksum: localChecksum,
                remote_version: target.version,
                remote_name: target.rawName,
                remote_checksum: target.checksum,
                reason: "identity_split",
            });
            continue;
        }

        if (sameVersion[0]) {
            const remote = sameVersion[0];
            matchedRemoteVersions.add(remote.version);
            const nameAligned = remote.name === file.name || remote.name === null;
            if (nameAligned && (remote.checksum === localChecksum || exactIdentityIsApplied(file, remote))) {
                alreadyApplied.push({
                    file: file.file,
                    version: file.version,
                    name: file.name,
                    local_checksum: localChecksum,
                    remote_checksum: remote.checksum,
                });
            } else {
                checksumDrift.push({
                    file: file.file,
                    version: file.version,
                    local_name: file.name,
                    local_checksum: localChecksum,
                    remote_version: remote.version,
                    remote_name: remote.rawName,
                    remote_checksum: remote.checksum,
                    reason: nameAligned ? "checksum_mismatch" : "name_mismatch",
                });
            }
            continue;
        }

        const remoteByName = sameName[0]!;
        matchedRemoteVersions.add(remoteByName.version);
        if (legacyIdentityIsApplied(file, remoteByName)) {
            alreadyApplied.push({
                file: file.file,
                version: file.version,
                name: file.name,
                local_checksum: localChecksum,
                remote_checksum: remoteByName.checksum,
            });
        } else {
            checksumDrift.push({
                file: file.file,
                version: file.version,
                local_name: file.name,
                local_checksum: localChecksum,
                remote_version: remoteByName.version,
                remote_name: remoteByName.rawName,
                remote_checksum: remoteByName.checksum,
                reason: "identity_split",
            });
        }
    }

    for (const collision of local.collisions) {
        if (remoteRows.some((row) => row.version === collision.version)) {
            matchedRemoteVersions.add(collision.version);
        }
    }

    const remoteOnly: RemoteOnlyMigrationEntry[] = remoteRows
        .filter((row) => !matchedRemoteVersions.has(row.version))
        .map((row) => ({
            version: row.version,
            name: row.rawName,
            checksum: row.checksum,
            applied_at: row.applied_at,
        }));

    return {
        ok: local.collisions.length === 0 && checksumDrift.length === 0,
        directory: dir,
        local_total: local.files.length,
        remote_total: remoteRows.length,
        local_version_collisions: local.collisions,
        checksum_drift: checksumDrift,
        remote_only: remoteOnly,
        pending,
        already_applied: alreadyApplied,
    };
}

function formatMigrationLedgerReconciliation(report: MigrationLedgerReconciliation): string {
    const lines: string[] = [
        `${report.ok ? "✅" : "❌"} Migration ledger reconciliation for ${report.directory}`,
        `Local files: ${report.local_total} | Remote ledger rows: ${report.remote_total ?? "unavailable"}`,
        `Pending: ${report.pending.length} | Applied: ${report.already_applied.length} | Collisions: ${report.local_version_collisions.length} | Checksum drift: ${report.checksum_drift.length} | Remote-only: ${report.remote_only.length}`,
    ];
    if (report.local_version_collisions.length > 0) {
        lines.push("", "Local version collisions (blocker):");
        for (const collision of report.local_version_collisions) {
            lines.push(`  - version ${collision.version}: ${collision.files.join(", ")}`);
        }
    }
    if (report.checksum_drift.length > 0) {
        lines.push("", "Checksum / identity drift (blocker):");
        for (const drift of report.checksum_drift) {
            lines.push(
                `  - ${drift.file} (version ${drift.version}, ${drift.reason}): local=${drift.local_checksum} vs remote(${drift.remote_version}, name=${drift.remote_name ?? "null"})=${drift.remote_checksum}`,
            );
        }
    }
    if (report.remote_only.length > 0) {
        lines.push("", "Remote-only migrations:");
        for (const entry of report.remote_only) {
            lines.push(`  - ${entry.version} (${entry.name ?? "unnamed"}) checksum=${entry.checksum}`);
        }
    }
    if (report.pending.length > 0) {
        lines.push("", "Pending local migrations:");
        for (const entry of report.pending) {
            lines.push(`  - ${entry.file} (${entry.version})`);
        }
    }
    return lines.join("\n");
}

function recordPayload(payload: unknown): Record<string, unknown> | null {
    return payload && typeof payload === "object" && !Array.isArray(payload)
        ? payload as Record<string, unknown>
        : null;
}

function confirmedMigrationReceipt(payload: unknown, expected: MigrationReceiptExpectation): boolean {
    const receipt = recordPayload(payload);
    if (!receipt || !isMigrationInventoryVersion(receipt["version"])) return false;
    const responseStatements = [expected.sql.trim()];
    const checksumStatements = [normalizedMigrationStatement(expected.sql)];
    const name = expected.name.trim();
    if (receipt["name"] !== name || JSON.stringify(receipt["statements"]) !== JSON.stringify(responseStatements)) return false;
    if (expected.version !== undefined && receipt["version"] !== expected.version) return false;
    return receipt["checksum"] === migrationInventoryChecksum({ version: receipt["version"], name, statements: checksumStatements });
}

function isAlreadyAppliedMigrationResponse(
    response: HttpResult<unknown>,
    migration: Required<MigrationReceiptExpectation>,
): boolean {
    if (response.ok || response.status !== 409 || response.transportError || response.responseReadError) return false;
    if (!response.data || typeof response.data !== "object" || Array.isArray(response.data)) return false;
    const body = response.data as Record<string, unknown>;
    const name = migration.name.trim();
    const statements = [normalizedMigrationStatement(migration.sql)];
    return body["code"] === "409"
        && body["message"] === "Migration already applied"
        && body["version"] === migration.version
        && body["name"] === name
        && body["checksum"] === migrationInventoryChecksum({ version: migration.version, name, statements });
}

function expectedBaselineChecksum(migration: MigrationFile): string {
    return migrationInventoryChecksum({
        version: migration.version,
        name: migration.name,
        statements: [`baseline:${migration.name}`],
    });
}

function confirmedBaselineReceipt(payload: unknown, migrations: MigrationFile[]): BaselineReceipt | null {
    const receipt = recordPayload(payload);
    if (!receipt || typeof receipt["marked"] !== "number" || typeof receipt["already_applied"] !== "number") return null;
    if (!Number.isSafeInteger(receipt["marked"]) || !Number.isSafeInteger(receipt["already_applied"])) return null;
    if (receipt["marked"] < 0 || receipt["already_applied"] < 0) return null;
    if (receipt["marked"] + receipt["already_applied"] !== migrations.length) return null;
    if (!Array.isArray(receipt["migrations"]) || receipt["migrations"].length !== receipt["marked"]) return null;
    const expected = new Map(migrations.map((migration) => [migration.version, migration]));
    const marked: MigrationFile[] = [];
    for (const rawMigration of receipt["migrations"]) {
        const migration = recordPayload(rawMigration);
        if (!migration || typeof migration["version"] !== "string") return null;
        const local = expected.get(migration["version"]);
        if (!local || migration["name"] !== local.name || migration["checksum"] !== expectedBaselineChecksum(local)) return null;
        expected.delete(migration["version"]);
        marked.push(local);
    }
    return expected.size === receipt["already_applied"]
        ? { marked, concurrentlyAlreadyApplied: receipt["already_applied"] }
        : null;
}

function baselineInventoryIsApplied(payload: unknown, migrations: MigrationFile[]): boolean {
    const inventory = migrationInventory(payload);
    if (!inventory) return false;
    const byVersion = new Map(inventory.map((migration) => [migration.version, migration]));
    return migrations.every((migration) => {
        const remote = byVersion.get(migration.version);
        return remote?.name === migration.name
            && remote.statements.length === 1
            && remote.statements[0] === `baseline:${migration.name}`
            && remote.checksum === expectedBaselineChecksum(migration);
    });
}

function confirmedSqlBatchReceipt(payload: unknown, expectedCommands: string[]): boolean {
    const receipt = recordPayload(payload);
    if (!receipt || receipt["command"] !== "BATCH" || !Array.isArray(receipt["statements"])) return false;
    if (receipt["statements"].length !== expectedCommands.length) return false;
    return receipt["statements"].every((rawStatement, index) => {
        const statement = recordPayload(rawStatement);
        if (!statement || statement["index"] !== index + 1 || statement["command"] !== expectedCommands[index]) return false;
        if (typeof statement["rowCount"] !== "number" || !Number.isSafeInteger(statement["rowCount"]) || statement["rowCount"] < 0) return false;
        if (typeof statement["durationMs"] !== "number" || !Number.isFinite(statement["durationMs"]) || statement["durationMs"] < 0) return false;
        return true;
    });
}

function schemaReloadStatus(payload: unknown): "notified" | "notification_failed" | null {
    const receipt = recordPayload(payload);
    const schemaReload = recordPayload(receipt?.["schema_reload"]);
    if (schemaReload?.["ddl_committed"] !== true) return null;
    return schemaReload["status"] === "notified" || schemaReload["status"] === "notification_failed"
        ? schemaReload["status"]
        : null;
}

function rlsStatementCommands(policyMode: "deny_all" | "owner"): string[] {
    return [
        "CREATE", "ALTER",
        ...Array.from({ length: 5 }, () => "DROP"),
        ...(policyMode === "owner" ? Array.from({ length: 4 }, () => "CREATE") : []),
    ];
}

function migrationPushFailureState(applied: string[], skipped: string[], failedFile: string) {
    return {
        applied_before_failure: [...applied],
        skipped_before_failure: [...skipped],
        failed_file: failedFile,
    };
}

function sqlReferencesVector(sql: string): boolean {
    return /\bvector\s*\(\s*\d+\s*\)/i.test(sql)
        || /::\s*vector\b/i.test(sql)
        || /\bvector_(cosine|l2|ip)_ops\b/i.test(sql)
        || /<=>|<#>|<->/.test(sql);
}

function sqlCreatesVectorExtension(sql: string): boolean {
    return /\bCREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?["']?vector["']?/i.test(sql);
}

function extensionRows(data: unknown): Array<Record<string, unknown>> {
    const shaped = data as { rows?: unknown[] };
    const rows = shaped?.rows || [];
    return Array.isArray(rows) ? rows as Array<Record<string, unknown>> : [];
}

export function vectorWarningsForPendingMigrations(
    migrations: Array<{ file: string; sql: string }>,
    vectorEnabled: boolean | null,
): string[] {
    const warnings: string[] = [];
    const vectorUsers = migrations.filter(({ sql }) => sqlReferencesVector(sql));
    const vectorCreators = migrations.filter(({ sql }) => sqlCreatesVectorExtension(sql));

    if (!vectorUsers.length && !vectorCreators.length) return warnings;

    if (vectorEnabled === false && vectorUsers.length && !vectorCreators.length) {
        warnings.push(
            `vector extension is not enabled, but pending migrations use vector types/operators: ${vectorUsers.map(({ file }) => file).join(", ")}`,
        );
    }

    if (vectorEnabled === false && vectorCreators.length) {
        warnings.push(
            `pending migrations will enable pgvector: ${vectorCreators.map(({ file }) => file).join(", ")}`,
        );
    }

    if (vectorEnabled === null) {
        warnings.push("could not verify whether vector extension is enabled");
    }

    return warnings;
}

export function registerDatabaseTools(
    server: ToolServer,
    http: HttpTransport | undefined,
    config: DatabaseToolsConfig = {}
): void {
    const { localOnly = false, readOnly = false, projectRef } = config;

    const localActions = ["lint_migrations", "lint", "rebase_migrations"] as const;
    const readActions = [
        "query", "list_tables", "describe_columns", "export_svadmin_schema", "list_indexes", "list_constraints",
        "list_extensions", "extension_catalog", "rls_status", "rls_policies",
        "list_auth_users", "get_auth_user",
        "connections", "stats", "slow_queries",
        "list_migrations", "migration_inventory", "migration_diff", "delivery_migration_plan", "project_url", "generate_types",
        "database_lint", "db_lint", "rpc_catalog", "list_rpcs", "migration_import", "governance_check",
        "role_check",
    ] as const;
    const writeActions = ["execute", "apply_migration", "push_migrations", "baseline_migrations", "repair_migration", "create_table_rls", "enable_extension", "disable_extension"] as const;
    const remoteActions = [...readActions, ...localActions] as const;
    const allActions = localOnly
        ? localActions
        : readOnly
            ? remoteActions
            : [...remoteActions, ...writeActions] as const;

    registerTool(server,
        "database",
        `Database operations: query, schema, RLS, migrations, stats.
Actions: ${allActions.join(", ")}${localOnly ? " (local-only mode)" : readOnly ? " (read-only mode)" : ""}`,
        {
            action: withDescription(stringEnum(allActions), "Action"),
            ref: projectRef ? Type.Optional(Type.String()) : optional(Type.String(), "Project ref"),
            // query / execute
            sql: optional(Type.String(), "[query/execute/apply_migration/lint_migrations/lint] SQL statement"),
            file: optional(Type.String(), "[query/execute/apply_migration/lint_migrations/lint] Read SQL from local file path (avoids shell escaping issues with $$ and multi-statement DDL)"),
            mode: optional(stringEnum(["read", "migration", "admin"]), "[query/execute] SQL execution mode: read, migration, or admin. execute defaults to migration; query defaults to read/auto"),
            admin: optional(Type.Boolean(), "[query/execute] Admin execution flag (required when mode=admin)"),
            dir: optional(Type.String(), "[push_migrations/baseline_migrations/lint_migrations/lint/rebase_migrations] Directory containing .sql migration files (default: supabase/migrations)"),
            dry_run: optional(Type.Boolean(), "[push_migrations/baseline_migrations] Preview changes without applying them"),
            strict: optional(Type.Boolean(), "[push_migrations/lint_migrations/lint/database_lint] Exit with error if high-risk issues or migrations are detected"),
            fail_on_high: optional(Type.Boolean(), "[push_migrations/lint_migrations/lint/database_lint] Alias for --strict"),
            fail_on_medium: optional(Type.Boolean(), "[push_migrations/lint_migrations/lint] Exit with error if medium-risk or high-risk migrations are detected"),
            format: optional(stringEnum(["text", "json"]), "[lint_migrations/lint/database_lint/rpc_catalog] Output format (default: text)"),
            // schema
            schema: optional(Type.String(), "[describe_columns/list_indexes/list_constraints/rls_status/rls_policies/create_table_rls/database_lint] Schema name (default: public)"),
            table: optional(Type.String(), "[describe_columns/indexes/constraints/rls_*] Table name"),
            schemas: optional(Type.Array(Type.String()), "[list_tables/generate_types/rpc_catalog/governance_check/role_check] Schemas array"),
            modules: optional(Type.Array(Type.Record(Type.String(), Type.Unknown()), { maxItems: 64 }), "[governance_check] JSON-safe database module declarations"),
            // auth users
            user_id: optional(Type.String(), "[get_auth_user] User UUID"),
            limit: optional(Type.Number(), "[list_auth_users] Max users (default: 20)"),
            // migration
            name: optional(Type.String(), "[apply_migration/repair_migration] Migration name"),
            version: optional(Type.String(), "[repair_migration] Target migration version"),
            repair_status: optional(stringEnum(["applied", "reverted"]), "[repair_migration] Target ledger status: applied or reverted (default: applied)"),
            expected_checksum: optional(Type.String(), "[repair_migration] Required CAS guard: current remote 64-hex checksum or 'absent'"),
            reason: optional(Type.String(), "[repair_migration] Audit reason recorded in repair receipt"),
            delivery_manifest: optional(Type.String(), "[delivery_migration_plan] Local immutable delivery manifest"),
            delivery_target: optional(Type.String(), "[delivery_migration_plan] Target name from the delivery manifest"),
            import_source: optional(stringEnum(["hasura", "nhost"]), "[migration_import] Source platform"),
            metadata_file: optional(Type.String(), "[migration_import] Hasura metadata JSON file"),
            output_dir: optional(Type.String(), "[migration_import] Output migration directory when write=true"),
            write: optional(Type.Boolean(), "[migration_import] Write the reviewed plan to output_dir; never applies SQL"),
            baseline_file: optional(Type.String(), "[rebase_migrations] Reviewed schema-only snapshot to use as the new baseline"),
            baseline_version: optional(Type.String(), "[rebase_migrations] New migration version for the baseline"),
            baseline_name: optional(Type.String(), "[rebase_migrations] New baseline migration name"),
            retain_after_version: optional(Type.String(), "[rebase_migrations] Retain migrations newer than this version"),
            // create_table_rls
            columns: optional(Type.String(), "[create_table_rls] Column definitions"),
            policy_mode: optional(stringEnum(["deny_all", "owner"]), "[create_table_rls] RLS policy mode (default: deny_all)"),
            owner_column: optional(Type.String(), "[create_table_rls owner] UUID owner column matched to auth.uid()"),
            extension: optional(Type.String(), "[enable_extension/disable_extension] PostgreSQL extension or pgflow"),
        },
        async (args) => {
            const { action } = args;
            if (localOnly && action !== "lint_migrations" && action !== "lint" && action !== "rebase_migrations") {
                throw new Error(`Database action '${String(action)}' requires Management API context`);
            }
            const managementHttp = (): HttpTransport => {
                if (!http) throw new Error(`Database action '${String(action)}' requires Management API context`);
                return http;
            };
            const ref = args.ref || projectRef;
            const schema = args.schema || "public";
            const schemas = args.schemas || ["public"];

            if (action === "rebase_migrations") {
                const sourceDirectory = args.dir || "supabase/migrations";
                const outputDirectory = args.output_dir;
                const baselineFile = args.baseline_file;
                const baselineVersion = args.baseline_version;
                if (typeof outputDirectory !== "string" || typeof baselineFile !== "string"
                    || typeof baselineVersion !== "string") {
                    throw new Error("rebase_migrations requires output_dir, baseline_file and baseline_version");
                }
                const options = {
                    sourceDirectory,
                    outputDirectory,
                    baselineFile,
                    baselineVersion,
                    ...(typeof args.baseline_name === "string" ? { baselineName: args.baseline_name } : {}),
                    ...(typeof args.retain_after_version === "string" ? { retainAfterVersion: args.retain_after_version } : {}),
                };
                if (args.write !== true) {
                    const files = readdirSync(sourceDirectory).filter((file) => file.endsWith(".sql")).sort();
                    const migrations = files.map((file) => {
                        const migration = readMigrationFile(sourceDirectory, file);
                        return { file, version: migration.version, name: migration.name, sql: migration.sql };
                    });
                    const plan = planMigrationRebase(migrations, options, readFileSync(baselineFile, "utf8"));
                    return { content: [{ type: "text" as const, text: JSON.stringify({ mode: "plan", ...plan }, null, 2) }] };
                }
                const plan = await rebaseMigrations(options);
                return { content: [{ type: "text" as const, text: JSON.stringify({ mode: "written", ...plan }, null, 2) }] };
            }

            if (action === "delivery_migration_plan") {
                const failure = (code: string, httpStatus: number | null = null): DatabaseToolResponse => ({
                    isError: true, content: [{ type: "text", text: JSON.stringify({
                        ok: false, operation: "database.delivery_migration_plan",
                        error: { code, http_status: httpStatus },
                    }) }],
                });
                if (typeof ref !== "string" || !ref
                    || typeof args.delivery_manifest !== "string" || !args.delivery_manifest
                    || typeof args.delivery_target !== "string" || !args.delivery_target
                    || (["sql", "file", "dir", "name", "admin", "mode", "dry_run"] as const).some(key => args[key] !== undefined)) {
                    return failure("INVALID_INPUT");
                }
                let path: string;
                try { path = migrationInventoryPath(ref) + "/inventory"; }
                catch { return failure("INVALID_INPUT"); }
                let archive: DeliveryMigrationArchive;
                try { archive = await readDeliveryMigrationArchive(args.delivery_manifest, args.delivery_target); }
                catch { return failure("INVALID_ARTIFACT"); }
                let response: HttpResult<unknown>;
                try { response = await managementHttp().get(path, { maxResponseBytes: MAX_MIGRATION_INVENTORY_BYTES }); }
                catch { return failure("HTTP_ERROR"); }
                if (!response.ok) return failure("HTTP_ERROR", response.transportError ? null : response.status);
                const body = recordPayload(response.data);
                const inventory = body?.["read_only"] === true && body["project_ref"] === ref
                    ? migrationInventory(body["migrations"]) : null;
                if (!inventory) return failure("INVALID_RESPONSE", response.status);
                const plan = deliveryMigrationPlan(archive, inventory, ref);
                return {
                    ...(plan.ledgerCompatible ? {} : { isError: true }),
                    content: [{ type: "text" as const, text: JSON.stringify(plan, null, 2) }],
                };
            }

            // Resolve SQL from --file if provided (avoids shell $$ and ; escaping)
            if (args.file && !args.sql && action !== "lint_migrations" && action !== "lint") {
                try {
                    args.sql = readFileSync(args.file, "utf-8");
                } catch (e: unknown) {
                    const message = e instanceof Error ? e.message : String(e);
                    return { content: [{ type: "text" as const, text: `❌ Failed to read file ${args.file}: ${message}` }] };
                }
            }

            const execSql = async (sql: string, mode?: "read" | "migration" | "admin", admin?: boolean) =>
                managementHttp().post(`/v1/projects/${ref}/database/sql`, {
                    sql,
                    ...(mode ? { mode } : {}),
                    ...(admin !== undefined ? { admin } : {}),
                });

            let text: string;
            switch (action) {
                case "query": {
                    if (!args.sql) throw new Error("'sql' or 'file' required");
                    if (readOnly) {
                        const upper = args.sql.trim().toUpperCase();
                        for (const kw of ["INSERT", "UPDATE", "DELETE", "DROP", "CREATE", "ALTER", "TRUNCATE"]) {
                            if (upper.startsWith(kw)) return { content: [{ type: "text" as const, text: `❌ Write blocked: ${kw} (read-only mode)` }] };
                        }
                    }
                    const r = await execSql(args.sql, args.mode, args.admin);
                    text = r.ok ? formatSqlResult(r.data) : `❌ Failed (${r.status}): ${JSON.stringify(r.data)}`;
                    break;
                }
                case "execute": {
                    if (readOnly) {
                        return { content: [{ type: "text" as const, text: "❌ Write blocked: execute (read-only mode)" }] };
                    }
                    if (!args.sql) throw new Error("'sql' or 'file' required");
                    const mode = args.mode || "migration";
                    const r = await execSql(args.sql, mode, args.admin);
                    text = r.ok ? formatSqlResult(r.data) : `❌ Failed (${r.status}): ${JSON.stringify(r.data)}`;
                    break;
                }
                case "list_tables": {
                    const sql = `SELECT schemaname as schema, tablename as table, tableowner as owner FROM pg_tables WHERE schemaname = ANY(ARRAY[${schemas.map((s: string) => `'${s}'`).join(",")}]) ORDER BY schemaname, tablename;`;
                    const r = await execSql(sql);
                    text = r.ok ? formatTableList(r.data, schemas) : `❌ Failed (${r.status})`;
                    break;
                }
                case "describe_columns": {
                    if (!args.table) throw new Error("'table' required");
                    const sql = `SELECT column_name, data_type, is_nullable, column_default, character_maximum_length FROM information_schema.columns WHERE table_schema = '${schema}' AND table_name = '${args.table}' ORDER BY ordinal_position;`;
                    const r = await execSql(sql);
                    text = r.ok ? formatColumnsList(r.data, schema, args.table) : `❌ Failed (${r.status})`;
                    break;
                }
                case "export_svadmin_schema": {
                    if (!args.table) throw new Error("'table' required");
                    const schemaName = validatedIdentifier(schema, "schema");
                    const tableName = validatedIdentifier(args.table, "table");
                    const schemaLiteral = `'${schemaName}'`;
                    const tableLiteral = `'${tableName}'`;
                    const regclassLiteral = `'${schemaName}.${tableName}'`;
                    const colSql = `SELECT column_name, data_type, is_nullable, column_default, character_maximum_length FROM information_schema.columns WHERE table_schema = ${schemaLiteral} AND table_name = ${tableLiteral} ORDER BY ordinal_position;`;
                    const colRes = await execSql(colSql);
                    if (!colRes.ok) throw new Error(`Failed to inspect columns (${colRes.status})`);

                    const conSql = `SELECT conname as name, contype as type, pg_get_constraintdef(oid) as definition FROM pg_constraint WHERE connamespace = ${schemaLiteral}::regnamespace AND conrelid = ${regclassLiteral}::regclass;`;
                    const conRes = await execSql(conSql);
                    if (!conRes.ok) throw new Error(`Failed to inspect constraints (${conRes.status})`);

                    const cols = buildSvadminColumns(colRes.data, conRes.data);
                    if (args.format === "json") {
                        return {
                            content: [{
                                type: "text" as const,
                                text: JSON.stringify({
                                    resource: args.table,
                                    sourceType: "databaseColumns",
                                    columns: cols,
                                }, null, 2),
                            }],
                        };
                    }

                    text = formatSvadminSchemaExport(args.table, cols);
                    break;
                }
                case "list_indexes": {
                    if (!args.table) throw new Error("'table' required");
                    const sql = `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = '${schema}' AND tablename = '${args.table}';`;
                    const r = await execSql(sql);
                    text = r.ok ? formatIndexList(r.data) : `❌ Failed (${r.status})`;
                    break;
                }
                case "list_constraints": {
                    if (!args.table) throw new Error("'table' required");
                    const sql = `SELECT conname as name, contype as type, pg_get_constraintdef(oid) as definition FROM pg_constraint WHERE connamespace = '${schema}'::regnamespace AND conrelid = '${schema}.${args.table}'::regclass;`;
                    const r = await execSql(sql);
                    text = r.ok ? formatConstraintList(r.data) : `❌ Failed (${r.status})`;
                    break;
                }
                case "list_extensions": {
                    const sql = `SELECT extname as name, extversion as version, n.nspname as schema FROM pg_extension e JOIN pg_namespace n ON e.extnamespace = n.oid ORDER BY extname;`;
                    const r = await execSql(sql);
                    text = r.ok ? formatExtensionList(r.data) : `❌ Failed (${r.status})`;
                    break;
                }
                case "extension_catalog": {
                    const path = `/v1/projects/${projectRefPathSegment(ref, action)}/database/extensions/catalog`;
                    const result = await managementHttp().get(path);
                    if (!result.ok || !Array.isArray(result.data)) throw new Error("Extension inventory unavailable");
                    return { content: [{ type: "text" as const, text: JSON.stringify(result.data) }] };
                }
                case "enable_extension":
                case "disable_extension": {
                    if (readOnly) throw new Error("Extension mutation blocked by read-only mode");
                    if (typeof args.extension !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(args.extension)) {
                        throw new Error("A valid extension name is required");
                    }
                    const enabled = action === "enable_extension";
                    const path = `/v1/projects/${projectRefPathSegment(ref, action)}/database/extensions`;
                    const result = enabled
                        ? await managementHttp().postReleaseMutation(path, { name: args.extension })
                        : await managementHttp().deleteReleaseMutation(path, { name: args.extension });
                    const data: unknown = result.data;
                    if (!result.ok || result.status !== 200 || !data || typeof data !== "object"
                        || !("name" in data) || data.name !== args.extension
                        || !("is_installed" in data) || typeof data.is_installed !== "boolean"
                        || !("installed_version" in data)
                        || (data.is_installed ? typeof data.installed_version !== "string" || !data.installed_version : data.installed_version !== null)
                        || (args.extension === "pgflow" ? !("is_enabled" in data) || data.is_enabled !== enabled || enabled && !data.is_installed : data.is_installed !== enabled)) {
                        throw new Error("Extension outcome unconfirmed; refresh inventory before retrying");
                    }
                    return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
                }
                case "rls_status": {
                    const sql = `SELECT tablename, rowsecurity as rls_enabled FROM pg_tables WHERE schemaname = '${schema}' ORDER BY tablename;`;
                    const r = await execSql(sql);
                    text = r.ok ? formatRlsStatus(r.data) : `❌ Failed (${r.status})`;
                    break;
                }
                case "rls_policies": {
                    if (!args.table) throw new Error("'table' required");
                    const sql = `SELECT policyname, cmd, permissive, roles, qual, with_check FROM pg_policies WHERE schemaname = '${schema}' AND tablename = '${args.table}';`;
                    const r = await execSql(sql);
                    text = r.ok ? formatRlsPolicies(r.data, schema, args.table) : `❌ Failed (${r.status})`;
                    break;
                }
                case "list_auth_users": {
                    const lim = args.limit || 20;
                    const sql = `SELECT id, email, role, email_confirmed_at, created_at, last_sign_in_at, is_sso_user FROM auth.users ORDER BY created_at DESC LIMIT ${lim};`;
                    const r = await execSql(sql);
                    text = r.ok ? formatAuthUsers(r.data) : `❌ Failed (${r.status})`;
                    break;
                }
                case "get_auth_user": {
                    if (!args.user_id) throw new Error("'user_id' required");
                    const sql = `SELECT id, email, role, email_confirmed_at, created_at, last_sign_in_at, raw_user_meta_data, is_sso_user, phone FROM auth.users WHERE id = '${args.user_id}';`;
                    const r = await execSql(sql);
                    text = r.ok ? formatSingleUser(r.data) : `❌ Failed (${r.status})`;
                    break;
                }
                case "connections": {
                    const sql = `SELECT pid, usename, application_name, client_addr, state, query_start, query FROM pg_stat_activity WHERE datname = current_database() ORDER BY query_start DESC LIMIT 50;`;
                    const r = await execSql(sql);
                    text = r.ok ? formatConnections(r.data) : `❌ Failed (${r.status})`;
                    break;
                }
                case "stats": {
                    const sql = `SELECT schemaname, relname as table_name, n_live_tup as row_count, pg_size_pretty(pg_total_relation_size(schemaname || '.' || relname)) as total_size, pg_size_pretty(pg_relation_size(schemaname || '.' || relname)) as table_size, pg_size_pretty(pg_total_relation_size(schemaname || '.' || relname) - pg_relation_size(schemaname || '.' || relname)) as index_size FROM pg_stat_user_tables ORDER BY pg_total_relation_size(schemaname || '.' || relname) DESC LIMIT 30;`;
                    const r = await execSql(sql);
                    text = r.ok ? formatDbStats(r.data) : `❌ Failed (${r.status})`;
                    break;
                }
                case "slow_queries": {
                    const sql = `SELECT query, calls, round(total_exec_time::numeric, 2) as total_exec_time_ms, round(mean_exec_time::numeric, 2) as mean_exec_time_ms, rows FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 10;`;
                    const r = await execSql(sql);
                    text = r.ok ? JSON.stringify(r.data, null, 2) : `❌ Failed (${r.status}): Ensure pg_stat_statements is enabled.`;
                    break;
                }
                case "list_migrations": {
                    const r = await execSql(`SELECT version, applied_at FROM schema_migrations ORDER BY version DESC LIMIT 50;`);
                    text = r.ok ? formatMigrations(r.data) : `❌ Failed (${r.status})`;
                    break;
                }
                case "migration_inventory": {
                    const response = await managementHttp().get(
                        migrationInventoryPath(ref),
                        { maxResponseBytes: MAX_MIGRATION_INVENTORY_BYTES },
                    );
                    return migrationInventoryResponse(response);
                }
                case "migration_diff": {
                    const dir = args.dir || "supabase/migrations";
                    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
                        throw new Error(`Migration directory not found: ${dir}`);
                    }
                    const response = await managementHttp().get(
                        migrationInventoryPath(ref),
                        { maxResponseBytes: MAX_MIGRATION_INVENTORY_BYTES },
                    );
                    if (!response.ok) {
                        return releaseControlFailure(
                            "database.migration_diff",
                            "HTTP_ERROR",
                            response.transportError ? null : response.status,
                        );
                    }
                    const reconciliation = reconcileMigrationDirectoryWithRemote(dir, response.data);
                    const formatted = args.format === "json"
                        ? JSON.stringify(reconciliation, null, 2)
                        : formatMigrationLedgerReconciliation(reconciliation);
                    const strictFailed = args.strict === true && reconciliation.remote_only.length > 0;
                    return {
                        content: [{ type: "text" as const, text: formatted }],
                        ...(!reconciliation.ok || strictFailed ? { isError: true } : {}),
                    };
                }
                case "migration_import": {
                    if (args.import_source !== "hasura" && args.import_source !== "nhost") {
                        throw new Error("migration_import requires import_source=hasura or nhost");
                    }
                    const metadata = args.metadata_file
                        ? JSON.parse(readFileSync(String(args.metadata_file), "utf8")) as unknown
                        : undefined;
                    const plan = createMigrationImportPlan({
                        source: args.import_source,
                        ...(typeof args.dir === "string" ? { directory: args.dir } : {}),
                        metadata,
                    });
                    const written = args.write === true
                        ? await writeMigrationImportPlan(plan, typeof args.output_dir === "string" ? args.output_dir : "")
                        : [];
                    return {
                        content: [{
                            type: "text" as const,
                            text: JSON.stringify({ ...plan, written_files: written, applied: false }, null, 2),
                        }],
                    };
                }
                case "project_url": {
                    const r = await managementHttp().get(`/v1/projects/${ref}`);
                    const api = recordPayload(recordPayload(r.data)?.["api"]);
                    const url = api?.["url"];
                    text = r.ok ? JSON.stringify({
                        url: typeof url === "string" && url ? url : `https://${ref}.supabase.co`,
                    }, null, 2) : `❌ Failed (${r.status})`;
                    break;
                }
                case "generate_types": {
                    const sql = `SELECT t.table_schema, t.table_name, c.column_name, c.data_type, c.is_nullable, c.column_default FROM information_schema.tables t JOIN information_schema.columns c ON t.table_name = c.table_name AND t.table_schema = c.table_schema WHERE t.table_schema = ANY(ARRAY[${schemas.map((s: string) => `'${s}'`).join(",")}]) AND t.table_type = 'BASE TABLE' ORDER BY t.table_schema, t.table_name, c.ordinal_position;`;
                    const r = await execSql(sql);
                    text = r.ok ? generateTypeScriptTypes(r.data, schemas) : `❌ Failed (${r.status})`;
                    break;
                }
                case "lint_migrations":
                case "lint": {
                    let migrationFiles: Array<{ file: string; sql: string }> = [];
                    const explicitInputs = [args.sql, args.file, args.dir]
                        .filter((input) => typeof input === "string" && input.length > 0);
                    if (explicitInputs.length > 1) {
                        throw new Error("Use only one of --sql, --file, or --dir for migration lint");
                    }

                    if (args.sql) {
                        migrationFiles = [{ file: "inline.sql", sql: args.sql }];
                    } else if (args.file) {
                        if (!existsSync(args.file) || !statSync(args.file).isFile()) {
                            throw new Error(`Migration file not found: ${args.file}`);
                        }
                        migrationFiles = [{ file: args.file, sql: readFileSync(args.file, "utf8") }];
                    } else {
                        const dir = args.dir || "supabase/migrations";
                        if (!existsSync(dir) || !statSync(dir).isDirectory()) {
                            throw new Error(`Migration directory not found: ${dir}`);
                        }

                        const files = readdirSync(dir)
                            .filter((file) => file.endsWith(".sql"))
                            .sort();

                        if (!files.length) {
                            text = `No .sql migration files found in ${dir}`;
                            break;
                        }

                        migrationFiles = sortMigrationFiles(files.map((file) => readMigrationFile(dir, file)));
                    }

                    const analysis = analyzeMigrationFiles(migrationFiles);
                    if (args.format === "json") {
                        text = JSON.stringify(analysis, null, 2);
                    } else {
                        text = formatMigrationRiskReport(analysis);
                    }

                    const strict = args.strict === true || args.fail_on_high === true;
                    const failOnMedium = args.fail_on_medium === true;
                    if ((strict && analysis.highRiskCount > 0) || (failOnMedium && (analysis.highRiskCount > 0 || analysis.mediumRiskCount > 0))) {
                        return { content: [{ type: "text" as const, text }], isError: true };
                    }
                    break;
                }
                case "apply_migration": {
                    if (!args.name || !args.sql) throw new Error("'name' and 'sql' required");
                    const r = await managementHttp().postReleaseMutation(
                        `/v1/projects/${ref}/database/migrations`,
                        { name: args.name, sql: args.sql },
                    );
                    if (!r.ok) return releaseControlMutationFailure("database.apply_migration", r);
                    if (r.status !== 200) {
                        return releaseControlFailure("database.apply_migration", "OUTCOME_UNKNOWN", r.status);
                    }
                    if (!confirmedMigrationReceipt(r.data, { name: args.name, sql: args.sql })) {
                        return releaseControlFailure("database.apply_migration", "OUTCOME_UNKNOWN", r.status);
                    }
                    text = `✅ Migration '${args.name}' applied`;
                    break;
                }
                case "push_migrations": {
                    const dir = args.dir || "supabase/migrations";
                    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
                        throw new Error(`Migration directory not found: ${dir}`);
                    }

                    const files = readdirSync(dir)
                        .filter((file) => file.endsWith(".sql"))
                        .sort();

                    if (!files.length) {
                        text = `No .sql migration files found in ${dir}`;
                        break;
                    }

                    const migrationFiles = sortMigrationFiles(files.map((file) => readMigrationFile(dir, file)));

                    const migrationsResult = await managementHttp().get(`/v1/projects/${ref}/database/migrations`);
                    if (!migrationsResult.ok) {
                        return releaseControlFailure(
                            "database.push_migrations",
                            "HTTP_ERROR",
                            migrationsResult.transportError ? null : migrationsResult.status,
                        );
                    }

                    const migrationPlan = migrationPushPlan(migrationsResult.data, migrationFiles);
                    const riskAnalysis = analyzeMigrationFiles(migrationPlan.pending);
                    const strict = args.strict === true || args.fail_on_high === true;
                    const failOnMedium = args.fail_on_medium === true;
                    const riskPolicyFailed = (strict && riskAnalysis.highRiskCount > 0)
                        || (failOnMedium && (riskAnalysis.highRiskCount > 0 || riskAnalysis.mediumRiskCount > 0));

                    if (args.dry_run) {
                        const pending = migrationPlan.pending;
                        const alreadyApplied = migrationPlan.alreadyApplied;
                        const pendingWithSql = pending;
                        let vectorEnabled: boolean | null = null;
                        if (pendingWithSql.some(({ sql }) => sqlReferencesVector(sql) || sqlCreatesVectorExtension(sql))) {
                            const extResult = await execSql("SELECT extname AS name FROM pg_extension WHERE extname = 'vector';");
                            vectorEnabled = extResult.ok
                                ? extensionRows(extResult.data).some((row) => row["name"] === "vector" || row["extname"] === "vector")
                                : null;
                        }
                        const warnings = vectorWarningsForPendingMigrations(pendingWithSql, vectorEnabled);
                        const riskReport = formatMigrationRiskReport(riskAnalysis);
                        text = [
                            `Migration dry run for ${dir}`,
                            `Total: ${migrationFiles.length}`,
                            "",
                            "Pending:",
                            ...(pending.length ? pending.map(({ file, version }) => `  - ${file} (${version})`) : ["  - none"]),
                            "",
                            "Already applied:",
                            ...(alreadyApplied.length ? alreadyApplied.map(({ file, version }) => `  - ${file} (${version})`) : ["  - none"]),
                            ...(warnings.length ? ["", "Warnings:", ...warnings.map((warning) => `  - ${warning}`)] : []),
                            "",
                            "Risk Assessment:",
                            ...riskReport.split("\n").map((line) => `  ${line}`),
                        ].join("\n");
                        return {
                            content: [{ type: "text" as const, text }],
                            ...(riskPolicyFailed || riskAnalysis.transactionalPushBlockerCount > 0
                                ? { isError: true }
                                : {}),
                        };
                    }

                    if (riskAnalysis.transactionalPushBlockerCount > 0) {
                        const riskReport = formatMigrationRiskReport(riskAnalysis);
                        return {
                            content: [{
                                type: "text" as const,
                                text: `❌ Migration push aborted because the transactional executor cannot run one or more statements:\n\n${riskReport}`,
                            }],
                            isError: true,
                        };
                    }

                    if (riskPolicyFailed) {
                        const riskReport = formatMigrationRiskReport(riskAnalysis);
                        return {
                            content: [{
                                type: "text" as const,
                                text: `❌ Migration push aborted due to strict risk policy:\n\n${riskReport}`,
                            }],
                            isError: true,
                        };
                    }

                    const pending = new Set(migrationPlan.pending.map(({ file }) => file));
                    const applied: string[] = [];
                    const skipped: string[] = [];
                    for (const { file, name, version, sql } of migrationFiles) {
                        if (!pending.has(file)) {
                            skipped.push(file);
                            continue;
                        }
                        const r = await managementHttp().postReleaseMutation(
                            `/v1/projects/${ref}/database/migrations`,
                            { name, sql, version },
                            // Version, name, and SQL checksum make this migration request idempotent.
                            { retryOnRateLimit: true },
                        );
                        if (r.ok && r.status === 200 && confirmedMigrationReceipt(r.data, { name, version, sql })) {
                            applied.push(file);
                        } else if (isAlreadyAppliedMigrationResponse(r, { name, version, sql })) {
                            skipped.push(file);
                        } else {
                            const safeState = migrationPushFailureState(applied, skipped, file);
                            if (r.ok) {
                                return releaseControlFailure("database.push_migrations", "OUTCOME_UNKNOWN", r.status, safeState);
                            }
                            return releaseControlMutationFailure("database.push_migrations", r, safeState);
                        }
                    }

                    text = [
                        `✅ Migration push completed for ${dir}`,
                        `Applied: ${applied.length}`,
                        `Skipped: ${skipped.length}`,
                        ...(applied.length ? ["", "Applied files:", ...applied.map((file) => `  - ${file}`)] : []),
                        ...(skipped.length ? ["", "Skipped files:", ...skipped.map((file) => `  - ${file}`)] : []),
                    ].join("\n");
                    break;
                }
                case "baseline_migrations": {
                    const dir = args.dir || "supabase/migrations";
                    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
                        throw new Error(`Migration directory not found: ${dir}`);
                    }

                    const files = readdirSync(dir)
                        .filter((file) => file.endsWith(".sql"))
                        .sort();

                    if (!files.length) {
                        text = `No .sql migration files found in ${dir}`;
                        break;
                    }

                    const migrationFiles = sortMigrationFiles(files.map((file) => readMigrationFile(dir, file)));

                    const r = await managementHttp().get(`/v1/projects/${ref}/database/migrations`);
                    if (!r.ok) {
                        return releaseControlFailure(
                            "database.baseline_migrations",
                            "HTTP_ERROR",
                            r.transportError ? null : r.status,
                        );
                    }

                    const migrationPlan = migrationBaselinePlan(r.data, migrationFiles);
                    const missing = migrationPlan.pending;
                    const alreadyApplied = migrationPlan.alreadyApplied;

                    if (args.dry_run) {
                        text = [
                            `Migration baseline dry run for ${dir}`,
                            `Total: ${migrationFiles.length}`,
                            "",
                            "Would mark as applied:",
                            ...(missing.length ? missing.map(({ file, version }) => `  - ${file} (${version})`) : ["  - none"]),
                            "",
                            "Already applied:",
                            ...(alreadyApplied.length ? alreadyApplied.map(({ file, version }) => `  - ${file} (${version})`) : ["  - none"]),
                        ].join("\n");
                        break;
                    }

                    if (!missing.length) {
                        text = [
                            `✅ Migration baseline already aligned for ${dir}`,
                            `Already applied: ${alreadyApplied.length}`,
                        ].join("\n");
                        break;
                    }

                    const baselineResult = await managementHttp().postReleaseMutation(
                        `/v1/projects/${ref}/database/migrations/baseline`,
                        { migrations: missing.map(({ name, version }) => ({ name, version })) },
                    );
                    if (!baselineResult.ok) {
                        return releaseControlMutationFailure("database.baseline_migrations", baselineResult);
                    }
                    if (baselineResult.status !== 200) {
                        return releaseControlFailure("database.baseline_migrations", "OUTCOME_UNKNOWN", baselineResult.status);
                    }
                    const receipt = confirmedBaselineReceipt(baselineResult.data, missing);
                    if (!receipt) {
                        return releaseControlFailure("database.baseline_migrations", "OUTCOME_UNKNOWN", baselineResult.status);
                    }
                    const inventoryResult = await managementHttp().get(
                        `/v1/projects/${ref}/database/migrations`,
                        { maxResponseBytes: MAX_MIGRATION_INVENTORY_BYTES },
                    );
                    if (!inventoryResult.ok || !baselineInventoryIsApplied(inventoryResult.data, missing)) {
                        return releaseControlFailure(
                            "database.baseline_migrations",
                            "OUTCOME_UNKNOWN",
                            inventoryResult.transportError ? null : inventoryResult.status,
                        );
                    }
                    text = [
                        `✅ Migration baseline completed for ${dir}`,
                        `Marked applied: ${receipt.marked.length}`,
                        `Already applied: ${alreadyApplied.length + receipt.concurrentlyAlreadyApplied}`,
                        ...(receipt.marked.length
                            ? ["", "Marked files:", ...receipt.marked.map(({ file, version }) => `  - ${file} (${version})`)]
                            : []),
                    ].join("\n");
                    break;
                }
                case "repair_migration": {
                    if (readOnly && !args.dry_run) {
                        throw new Error("Migration repair blocked by read-only mode");
                    }
                    const targetVersion = typeof args.version === "string" ? args.version.trim() : "";
                    if (!isMigrationInventoryVersion(targetVersion)) {
                        throw new Error("repair_migration requires a valid positive bigint --version");
                    }
                    const repairStatus = args.repair_status ?? "applied";
                    if (repairStatus !== "applied" && repairStatus !== "reverted") {
                        throw new Error("repair_migration --repair_status must be 'applied' or 'reverted'");
                    }
                    const dir = args.dir || "supabase/migrations";
                    let resolvedName: string | null = typeof args.name === "string" && args.name.trim() ? args.name.trim() : null;
                    let resolvedSql: string | undefined = typeof args.sql === "string" && args.sql.trim() ? args.sql : undefined;
                    let resolvedStatements: string[] = [];

                    if (repairStatus === "applied") {
                        if (args.file) {
                            const fileVersion = migrationVersionFromFilename(args.file);
                            if (fileVersion !== targetVersion) {
                                throw new Error(
                                    `File ${basename(args.file)} has version ${fileVersion}, which does not match --version ${targetVersion}`,
                                );
                            }
                            resolvedName ??= basename(args.file, ".sql");
                        }
                        if (!resolvedSql && existsSync(dir) && statSync(dir).isDirectory()) {
                            const localInspection = inspectLocalMigrationDirectory(dir);
                            const collision = localInspection.collisions.find((entry) => entry.version === targetVersion);
                            if (collision) {
                                throw new Error(
                                    `Migration version collision for ${targetVersion}: ${collision.files.join(" and ")}. Rename duplicate local files before repairing the remote ledger.`,
                                );
                            }
                            const localMatch = localInspection.nonCollidingFiles.find((entry) => entry.version === targetVersion);
                            if (localMatch) {
                                resolvedName ??= localMatch.name;
                                resolvedSql = localMatch.sql;
                            }
                        }
                        if (!resolvedSql && !resolvedName) {
                            throw new Error(
                                `Local migration file for version ${targetVersion} not found in ${dir}; pass --file, --dir, or --name`,
                            );
                        }
                        resolvedName ??= targetVersion;
                        resolvedStatements = resolvedSql !== undefined
                            ? [normalizedMigrationStatement(resolvedSql)]
                            : [`baseline:${resolvedName}`];
                    }

                    const expectedTargetChecksum = repairStatus === "applied"
                        ? migrationInventoryChecksum({
                            version: targetVersion,
                            name: resolvedName,
                            statements: resolvedStatements,
                        })
                        : null;

                    const inventoryPath = migrationInventoryPath(ref);
                    const beforeInventory = await managementHttp().get(
                        inventoryPath,
                        { maxResponseBytes: MAX_MIGRATION_INVENTORY_BYTES },
                    );
                    if (!beforeInventory.ok) {
                        return releaseControlFailure(
                            "database.repair_migration",
                            "HTTP_ERROR",
                            beforeInventory.transportError ? null : beforeInventory.status,
                        );
                    }
                    const remoteRows = parseRemoteLedgerRows(beforeInventory.data);
                    const currentRemote = remoteRows.find((row) => row.version === targetVersion) ?? null;
                    const currentRemoteChecksum = currentRemote ? currentRemote.checksum : "absent";

                    if (args.dry_run) {
                        const providedExpected = typeof args.expected_checksum === "string" ? args.expected_checksum.trim() : null;
                        const dryRunReport = {
                            mode: "dry_run" as const,
                            version: targetVersion,
                            repair_status: repairStatus,
                            current_remote_checksum: currentRemoteChecksum,
                            current_remote_name: currentRemote?.rawName ?? null,
                            expected_checksum_matched: providedExpected === null ? null : providedExpected === currentRemoteChecksum,
                            target_name: resolvedName,
                            target_checksum: expectedTargetChecksum,
                        };
                        text = args.format === "json"
                            ? JSON.stringify(dryRunReport, null, 2)
                            : [
                                `Migration repair dry run for version ${targetVersion}`,
                                `Target status: ${repairStatus}`,
                                `Current remote checksum: ${currentRemoteChecksum}${currentRemote?.rawName ? ` (name=${currentRemote.rawName})` : ""}`,
                                ...(expectedTargetChecksum ? [`Target checksum: ${expectedTargetChecksum} (name=${resolvedName})`] : []),
                                `Next step: re-run with --expected_checksum ${currentRemoteChecksum}`,
                            ].join("\n");
                        break;
                    }

                    const expectedChecksum = typeof args.expected_checksum === "string"
                        ? args.expected_checksum.trim()
                        : "";
                    if (expectedChecksum !== "absent" && !/^[0-9a-f]{64}$/.test(expectedChecksum)) {
                        throw new Error(
                            "repair_migration requires --expected_checksum (<64-hex>|absent); run 'supacloud database migration_diff' or 'repair_migration --dry_run' first",
                        );
                    }
                    if (currentRemoteChecksum !== expectedChecksum) {
                        return releaseControlFailure(
                            "database.repair_migration",
                            "MUTATION_NOT_SUCCEEDED",
                            409,
                            {
                                version: targetVersion,
                                expected_checksum: expectedChecksum,
                                actual_checksum: currentRemoteChecksum,
                            },
                        );
                    }

                    const safeRef = projectRefPathSegment(ref, "repair_migration");
                    const repairResponse = await managementHttp().postReleaseMutation(
                        `/v1/projects/${safeRef}/database/migrations/repair`,
                        {
                            version: targetVersion,
                            status: repairStatus,
                            expected_checksum: expectedChecksum,
                            ...(repairStatus === "applied" && resolvedName ? { name: resolvedName } : {}),
                            ...(repairStatus === "applied" && resolvedSql !== undefined ? { sql: resolvedSql } : {}),
                            ...(typeof args.reason === "string" && args.reason.trim() ? { reason: args.reason.trim() } : {}),
                        },
                    );
                    if (!repairResponse.ok) {
                        return releaseControlMutationFailure("database.repair_migration", repairResponse, {
                            version: targetVersion,
                            repair_status: repairStatus,
                        });
                    }
                    if (repairResponse.status !== 200) {
                        return releaseControlFailure("database.repair_migration", "OUTCOME_UNKNOWN", repairResponse.status);
                    }
                    const repairReceipt = recordPayload(repairResponse.data);
                    if (!repairReceipt
                        || repairReceipt["version"] !== targetVersion
                        || repairReceipt["status"] !== repairStatus
                        || (repairStatus === "applied" && (repairReceipt["checksum"] !== expectedTargetChecksum || repairReceipt["name"] !== resolvedName))
                        || (repairStatus === "reverted" && repairReceipt["checksum"] !== null)) {
                        return releaseControlFailure("database.repair_migration", "OUTCOME_UNKNOWN", repairResponse.status);
                    }

                    const afterInventory = await managementHttp().get(
                        inventoryPath,
                        { maxResponseBytes: MAX_MIGRATION_INVENTORY_BYTES },
                    );
                    if (!afterInventory.ok) {
                        return releaseControlFailure(
                            "database.repair_migration",
                            "OUTCOME_UNKNOWN",
                            afterInventory.transportError ? null : afterInventory.status,
                        );
                    }
                    const afterRows = parseRemoteLedgerRows(afterInventory.data);
                    const postRow = afterRows.find((row) => row.version === targetVersion) ?? null;
                    const postVerified = repairStatus === "applied"
                        ? postRow !== null && postRow.checksum === expectedTargetChecksum && postRow.rawName === resolvedName
                        : postRow === null;
                    if (!postVerified) {
                        return releaseControlFailure("database.repair_migration", "OUTCOME_UNKNOWN", afterInventory.status);
                    }

                    text = args.format === "json"
                        ? JSON.stringify(repairReceipt, null, 2)
                        : [
                            `✅ Migration ledger repaired for version ${targetVersion}`,
                            `Status: ${repairStatus}`,
                            ...(resolvedName ? [`Name: ${resolvedName}`] : []),
                            `Previous checksum: ${String(repairReceipt["previous_checksum"] ?? "absent")}`,
                            `Current checksum: ${String(repairReceipt["checksum"] ?? "absent")}`,
                            `Repaired at: ${String(repairReceipt["repaired_at"] ?? "unknown")}`,
                        ].join("\n");
                    break;
                }
                case "create_table_rls": {
                    if (!args.table || !args.columns) throw new Error("'table' and 'columns' required");
                    const qualifiedTable = `${quoteIdentifier(schema, "schema")}.${quoteIdentifier(args.table, "table")}`;
                    const columns = validateColumnDefinitions(args.columns);
                    const policyMode = args.policy_mode || "deny_all";
                    if (policyMode !== "deny_all" && policyMode !== "owner") throw new Error("Invalid RLS policy mode");
                    const policySql = buildRlsPolicySql(qualifiedTable, policyMode, args.owner_column);
                    const sql = `BEGIN; CREATE TABLE IF NOT EXISTS ${qualifiedTable} (${columns}); ALTER TABLE ${qualifiedTable} ENABLE ROW LEVEL SECURITY; ${policySql} COMMIT;`;
                    const r = await managementHttp().postReleaseMutation(
                        `/v1/projects/${ref}/database/sql`,
                        { sql, mode: "migration" },
                    );
                    if (!r.ok) return releaseControlMutationFailure("database.create_table_rls", r);
                    if (r.status !== 200) {
                        return releaseControlFailure("database.create_table_rls", "OUTCOME_UNKNOWN", r.status);
                    }
                    if (!confirmedSqlBatchReceipt(r.data, rlsStatementCommands(policyMode))) {
                        return releaseControlFailure("database.create_table_rls", "OUTCOME_UNKNOWN", r.status);
                    }
                    const reloadStatus = schemaReloadStatus(r.data);
                    if (reloadStatus === "notification_failed") {
                        return releaseControlFailure(
                            "database.create_table_rls",
                            "PARTIAL_SUCCESS",
                            r.status,
                            { ddl_committed: true, schema_reload: { status: reloadStatus } },
                        );
                    }
                    if (reloadStatus !== "notified") {
                        return releaseControlFailure("database.create_table_rls", "OUTCOME_UNKNOWN", r.status);
                    }
                    text = `✅ Table '${schema}.${args.table}' created with RLS (${policyMode === "owner" ? "auth.uid() owner policy" : "deny-all by default"})`;
                    break;
                }
                case "database_lint":
                case "db_lint": {
                    const targetSchema = args.schema || "public";
                    const safeRef = projectRefPathSegment(ref, "database_lint");
                    const r = await managementHttp().get(`/v1/projects/${safeRef}/database/linter?schema=${encodeURIComponent(targetSchema)}`);
                    if (!r.ok) {
                        return { content: [{ type: "text" as const, text: `❌ Database lint request failed (${r.status})` }], isError: true };
                    }
                    if (args.format === "json") {
                        text = JSON.stringify(r.data, null, 2);
                    } else {
                        text = formatDatabaseLintReport(r.data);
                    }
                    const strict = args.strict === true || args.fail_on_high === true;
                    const dangerCount = recordPayload(r.data)?.["danger_count"];
                    if (typeof dangerCount !== "number" || !Number.isSafeInteger(dangerCount) || dangerCount < 0) {
                        throw new Error("Invalid database lint response: danger_count must be a nonnegative integer");
                    }
                    if (strict && dangerCount > 0) {
                        return { content: [{ type: "text" as const, text }], isError: true };
                    }
                    break;
                }
                case "governance_check": {
                    const schemasList = args.schemas && args.schemas.length > 0 ? args.schemas : (args.schema ? [args.schema] : ["public"]);
                    const safeRef = projectRefPathSegment(ref, "governance_check");
                    const r = await managementHttp().post(`/v1/projects/${safeRef}/database/module-check`, {
                        modules: args.modules,
                        schemas: schemasList,
                    });
                    if (!r.ok) {
                        return { content: [{ type: "text" as const, text: `❌ Database module check failed (${r.status})` }], isError: true };
                    }
                    const result = recordPayload(r.data);
                    if (!result || typeof result["ok"] !== "boolean" || !Array.isArray(result["reports"])) {
                        throw new Error("Invalid database module check response");
                    }
                    text = formatModuleCheckReport(r.data);
                    if (!result["ok"]) {
                        return { content: [{ type: "text" as const, text }], isError: true };
                    }
                    break;
                }
                case "role_check": {
                    const schemasList = args.schemas && args.schemas.length > 0 ? args.schemas : (args.schema ? [args.schema] : ["public"]);
                    const safeRef = projectRefPathSegment(ref, "role_check");
                    const r = await managementHttp().post(`/v1/projects/${safeRef}/database/role-check`, {
                        schemas: schemasList,
                    });
                    if (!r.ok) {
                        return { content: [{ type: "text" as const, text: `❌ Database role check failed (${r.status})` }], isError: true };
                    }
                    const result = recordPayload(r.data);
                    if (!result || typeof result["ok"] !== "boolean" || !recordPayload(result["state"])
                        || (result["error"] !== undefined && typeof result["error"] !== "string")) {
                        throw new Error("Invalid database role check response");
                    }
                    text = JSON.stringify(r.data, null, 2);
                    if (!result["ok"]) {
                        return { content: [{ type: "text" as const, text }], isError: true };
                    }
                    break;
                }
                case "rpc_catalog":
                case "list_rpcs": {
                    const schemasList = args.schemas && args.schemas.length > 0 ? args.schemas : (args.schema ? [args.schema] : ["public", "api"]);
                    const safeRef = projectRefPathSegment(ref, "rpc_catalog");
                    const r = await managementHttp().get(`/v1/projects/${safeRef}/database/rpc-catalog?schemas=${encodeURIComponent(schemasList.join(","))}`);
                    if (!r.ok) {
                        return { content: [{ type: "text" as const, text: `❌ RPC catalog request failed (${r.status})` }], isError: true };
                    }
                    if (args.format === "json") {
                        text = JSON.stringify(r.data, null, 2);
                    } else {
                        text = formatRpcCatalog(r.data);
                    }
                    break;
                }
                default: text = `❌ Unknown action: ${action}`;
            }
            return { content: [{ type: "text" as const, text }] };
        }
    );
}

function quoteIdentifier(value: unknown, label: string): string {
    return `"${validatedIdentifier(value, label)}"`;
}

function validatedIdentifier(value: unknown, label: string): string {
    if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value)) {
        throw new Error(`Invalid ${label} identifier`);
    }
    return value;
}

function validateColumnDefinitions(value: unknown): string {
    if (typeof value !== "string") throw new Error("Invalid column definitions");
    const columns = value.trim();
    if (!columns || columns.length > 16_384) throw new Error("Invalid column definitions");
    if (
        /[;\0]/.test(columns)
        || /--|\/\*|\*\//.test(columns)
        || /\b(?:ALTER|CREATE|DROP|GRANT|REVOKE|TRUNCATE|COPY|CALL|DO)\b/i.test(columns)
    ) {
        throw new Error("Unsafe column definitions");
    }
    return columns;
}

function buildRlsPolicySql(
    qualifiedTable: string,
    policyMode: "deny_all" | "owner",
    ownerColumnValue: unknown,
): string {
    const policyNames = [
        "Enable ALL for authenticated",
        "SupaCloud owner select",
        "SupaCloud owner insert",
        "SupaCloud owner update",
        "SupaCloud owner delete",
    ];
    const dropPolicies = policyNames
        .map((name) => `DROP POLICY IF EXISTS "${name}" ON ${qualifiedTable};`)
        .join(" ");
    if (policyMode === "deny_all") return dropPolicies;

    const ownerColumn = quoteIdentifier(ownerColumnValue, "owner column");
    const predicate = `auth.uid() IS NOT NULL AND auth.uid() = ${ownerColumn}`;
    return `${dropPolicies}
      CREATE POLICY "SupaCloud owner select" ON ${qualifiedTable} FOR SELECT TO authenticated USING (${predicate});
      CREATE POLICY "SupaCloud owner insert" ON ${qualifiedTable} FOR INSERT TO authenticated WITH CHECK (${predicate});
      CREATE POLICY "SupaCloud owner update" ON ${qualifiedTable} FOR UPDATE TO authenticated USING (${predicate}) WITH CHECK (${predicate});
      CREATE POLICY "SupaCloud owner delete" ON ${qualifiedTable} FOR DELETE TO authenticated USING (${predicate});`;
}

// ── Format Helpers ──
function formatDatabaseLintReport(data: unknown): string {
    if (!data || typeof data !== "object") return JSON.stringify(data, null, 2);
    const d = data as {
        schema?: string;
        total_issues?: number;
        danger_count?: number;
        warning_count?: number;
        info_count?: number;
        issues?: Array<{
            type: string;
            severity: string;
            category: string;
            schema_name: string;
            object_name: string;
            detail: string;
            recommendation: string;
            fix_sql: string;
        }>;
    };

    if (!d.issues || d.issues.length === 0) {
        return "✅ Database Lint: No issues found! Schema follows best practices for RLS, primary keys, and function security.";
    }

    const lines: string[] = [];
    const icon = (d.danger_count || 0) > 0 ? "🔴" : (d.warning_count || 0) > 0 ? "🟡" : "ℹ️";
    lines.push(`${icon} Database Lint (${d.schema || "public"}): ${d.total_issues} issue(s) detected [${d.danger_count || 0} Danger, ${d.warning_count || 0} Warning, ${d.info_count || 0} Info]`);
    lines.push("");

    for (const issue of d.issues) {
        const itemIcon = issue.severity === "danger" ? "🔴" : issue.severity === "warning" ? "🟡" : "ℹ️";
        lines.push(`  ${itemIcon} [${issue.severity.toUpperCase()}] ${issue.schema_name}.${issue.object_name} (${issue.type})`);
        lines.push(`     Detail: ${issue.detail}`);
        lines.push(`     Recommendation: ${issue.recommendation}`);
        if (issue.fix_sql) {
            lines.push(`     Fix SQL: ${issue.fix_sql}`);
        }
        lines.push("");
    }

    return lines.join("\n").trimEnd();
}

function formatModuleCheckReport(data: unknown): string {
    const result = recordPayload(data);
    const reports = Array.isArray(result?.["reports"]) ? result["reports"] : [];
    const lines: string[] = [];
    for (const raw of reports) {
        const report = recordPayload(raw);
        if (!report) continue;
        const name = typeof report["module"] === "string" ? report["module"] : "unknown";
        const ok = report["ok"] === true;
        lines.push(`module: ${name} (${ok ? "ok" : "FAILED"})`);
        const issues = Array.isArray(report["issues"]) ? report["issues"] : [];
        if (issues.length === 0) lines.push("  no issues");
        for (const rawIssue of issues) {
            const issue = recordPayload(rawIssue);
            if (!issue) continue;
            const severity = typeof issue["severity"] === "string" ? issue["severity"] : "error";
            const code = typeof issue["code"] === "string" ? issue["code"] : "unknown";
            const object = typeof issue["object"] === "string" ? issue["object"] : "?";
            const message = typeof issue["message"] === "string" ? issue["message"] : "";
            lines.push(`  ${severity} ${code} ${object} ${message}`);
        }
    }
    return lines.length > 0 ? lines.join("\n") : JSON.stringify(data, null, 2);
}

function formatRpcCatalog(data: unknown): string {
    if (!data || typeof data !== "object") return JSON.stringify(data, null, 2);
    const d = data as {
        schemas?: string[];
        total_rpcs?: number;
        commands?: number;
        queries?: number;
        internal?: number;
        rpcs?: Array<{
            schema_name: string;
            function_name: string;
            identity_args: string;
            arguments_display: string;
            return_type: string;
            volatility: string;
            security: string;
            search_path: string | null;
            inferred_kind: string;
            smart_tags: Record<string, unknown>;
        }>;
    };

    if (!d.rpcs || d.rpcs.length === 0) {
        return `No RPC functions found in schema(s): ${(d.schemas || []).join(", ")}`;
    }

    const lines: string[] = [];
    lines.push(`📋 RPC Catalog (${d.total_rpcs || d.rpcs.length} total: ${d.commands || 0} commands, ${d.queries || 0} queries, ${d.internal || 0} internal)`);
    lines.push("");

    for (const rpc of d.rpcs) {
        const kindBadge = rpc.inferred_kind === "command" ? "⚡ [COMMAND]" : rpc.inferred_kind === "query" ? "🔍 [QUERY]" : "🔒 [INTERNAL]";
        const secBadge = rpc.security === "DEFINER" ? "🛡️ DEFINER" : "👤 INVOKER";
        lines.push(`  ${kindBadge} ${rpc.schema_name}.${rpc.function_name}(${rpc.identity_args}) -> ${rpc.return_type}`);
        lines.push(`     Security: ${secBadge} | Volatility: ${rpc.volatility}${rpc.search_path ? ` | search_path: ${rpc.search_path}` : ""}`);
        const tagEntries = Object.entries(rpc.smart_tags || {});
        if (tagEntries.length > 0) {
            lines.push(`     Tags: ${tagEntries.map(([k, v]) => `@${k}${v === true ? "" : ` ${v}`}`).join(", ")}`);
        }
    }

    return lines.join("\n");
}

function formatSqlResult(data: unknown): string {
    if (!data || typeof data !== "object") return JSON.stringify(data, null, 2);
    const r = data as { rows?: unknown[]; rowCount?: number };
    if (r.rows?.length) return `✅ ${r.rowCount || r.rows.length} row(s):\n\n${JSON.stringify(r.rows, null, 2)}`;
    if (r.rows && r.rows.length === 0) return "✅ Query OK. No rows returned.";
    return JSON.stringify(data, null, 2);
}

function responseRows<T extends TSchema>(data: unknown, rowSchema: T) {
    const rows = recordPayload(data)?.["rows"];
    const schema = Type.Array(rowSchema);
    if (!Value.Check(schema, rows)) throw new Error("Invalid database response: unexpected rows");
    return Value.Decode(schema, rows);
}

const authUserSchema = Type.Object({
    id: Type.String(),
    email: Type.Union([Type.String(), Type.Null()]),
    role: Type.Union([Type.String(), Type.Null()]),
    created_at: Type.String(),
    phone: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    email_confirmed_at: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    last_sign_in_at: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    is_sso_user: Type.Optional(Type.Boolean()),
    raw_user_meta_data: Type.Optional(Type.Unknown()),
});

function formatTableList(data: unknown, schemas: string[]): string {
    const rows = responseRows(data, Type.Object({ schema: Type.String(), table: Type.String() }));
    if (!rows.length) return `No tables in: ${schemas.join(", ")}`;
    const grouped: Record<string, string[]> = {};
    for (const r of rows) { (grouped[r.schema] ??= []).push(r.table); }
    let out: string = "📋 Tables:\n\n";
    for (const [s, ts] of Object.entries(grouped)) { out += `Schema: ${s}\n${ts.map(t => `  - ${t}`).join("\n")}\n\n`; }
    return out;
}

function formatColumnsList(data: unknown, schema: string, table: string): string {
    const rows = responseRows(data, Type.Object({
        column_name: Type.String(), data_type: Type.String(), is_nullable: Type.String(),
        character_maximum_length: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
        column_default: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }));
    if (!rows.length) return `No columns for ${schema}.${table}`;
    let out = `📋 Columns for ${schema}.${table}:\n\n`;
    for (const c of rows) {
        const type = c.character_maximum_length ? `${c.data_type}(${c.character_maximum_length})` : c.data_type;
        out += `  - ${c.column_name}: ${type} ${c.is_nullable === "YES" ? "NULL" : "NOT NULL"}${c.column_default ? ` DEFAULT ${c.column_default}` : ""}\n`;
    }
    return out;
}

function formatIndexList(data: unknown): string {
    const rows = responseRows(data, Type.Object({ indexname: Type.String(), indexdef: Type.String() }));
    if (!rows.length) return "No indexes.";
    return "📇 Indexes:\n\n" + rows.map((i) => `  - ${i.indexname}\n    ${i.indexdef}\n`).join("\n");
}

function formatConstraintList(data: unknown): string {
    const rows = responseRows(data, Type.Object({ name: Type.String(), type: Type.String(), definition: Type.String() }));
    if (!rows.length) return "No constraints.";
    const types: Record<string, string> = { p: "PK", f: "FK", u: "UNIQUE", c: "CHECK" };
    return "🔗 Constraints:\n\n" + rows.map((c) => `  - ${c.name} (${types[c.type] || c.type})\n    ${c.definition}\n`).join("\n");
}

export interface SvadminColumnMeta {
    name: string;
    type: string;
    nullable: boolean;
    isPrimary: boolean;
    defaultValue?: string | null;
    isForeignKey: boolean;
    referencesResource?: string;
}

export function buildSvadminColumns(colData: unknown, conData: unknown): SvadminColumnMeta[] {
    const colRows = responseRows(colData, Type.Object({
        column_name: Type.String(),
        data_type: Type.String(),
        is_nullable: Type.String(),
        character_maximum_length: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
        column_default: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }));

    const conRows = responseRows(conData, Type.Object({
        name: Type.String(),
        type: Type.String(),
        definition: Type.String(),
    }));

    const pkConstraint = conRows.find((c) => c.type === "p");
    const pkCols = new Set<string>();
    if (pkConstraint) {
        const match = pkConstraint.definition.match(/\(([^)]+)\)/);
        if (match?.[1]) {
            match[1].split(",").map((s) => s.trim().replace(/"/g, "")).forEach((c) => pkCols.add(c));
        }
    }

    const fkMap = new Map<string, string>();
    for (const c of conRows) {
        if (c.type === "f") {
            const match = c.definition.match(/FOREIGN KEY\s*\(([^)]+)\)\s*REFERENCES\s*([^(]+)/i);
            if (match?.[1] && match?.[2]) {
                const colName = match[1].trim().replace(/"/g, "");
                const refTable = match[2].trim().split(".").pop()?.replace(/"/g, "") ?? "";
                fkMap.set(colName, refTable);
            }
        }
    }

    return colRows.map((c) => {
        const isPrimary = pkCols.has(c.column_name) || c.column_name === "id";
        const ref = fkMap.get(c.column_name);
        return {
            name: c.column_name,
            type: c.data_type,
            nullable: c.is_nullable === "YES",
            isPrimary,
            ...(c.column_default ? { defaultValue: c.column_default } : {}),
            isForeignKey: Boolean(ref || c.column_name.endsWith("_id")),
            ...(ref ? { referencesResource: ref } : {}),
        };
    });
}

export function formatSvadminSchemaExport(table: string, columns: SvadminColumnMeta[]): string {
    const payload = {
        resource: table,
        sourceType: "databaseColumns",
        columns,
    };
    return `SVAdmin schema for '${table}'\n\n` +
        `Pass this object to svadmin_generateResource. The CLI does not generate the resource.\n` +
        `${JSON.stringify(payload, null, 2)}\n\n` +
        `Column metadata (${columns.length}):\n` +
        columns.map((c) => `  - ${c.name}: ${c.type}${c.isPrimary ? " [PK]" : ""}${c.isForeignKey ? ` [FK -> ${c.referencesResource ?? "inferred"}]` : ""}${c.nullable ? " (nullable)" : " (required)"}`).join("\n");
}

function formatExtensionList(data: unknown): string {
    const rows = responseRows(data, Type.Object({ name: Type.String(), version: Type.String(), schema: Type.String() }));
    if (!rows.length) return "No extensions.";
    return "🔌 Extensions:\n\n" + rows.map((e) => `  - ${e.name} v${e.version} (${e.schema})`).join("\n");
}

function formatRlsStatus(data: unknown): string {
    const rows = responseRows(data, Type.Object({ tablename: Type.String(), rls_enabled: Type.Boolean() }));
    if (!rows.length) return "No tables.";
    return "🔒 RLS Status:\n\n" + rows.map((t) => `  - ${t.tablename}: ${t.rls_enabled ? "✅ ON" : "❌ OFF"}`).join("\n");
}

function formatRlsPolicies(data: unknown, schema: string, table: string): string {
    const rows = responseRows(data, Type.Object({
        policyname: Type.String(), cmd: Type.String(), permissive: Type.String(),
        roles: Type.Optional(Type.Array(Type.String())),
        qual: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        with_check: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }));
    if (!rows.length) return `No RLS policies on ${schema}.${table}.`;
    let out = `🛡️ RLS Policies on ${schema}.${table}:\n\n`;
    for (const p of rows) {
        out += `  - ${p.policyname} (${p.cmd}, ${p.permissive})\n    Roles: ${p.roles?.join(", ") || "PUBLIC"}\n`;
        if (p.qual) out += `    USING: ${p.qual}\n`;
        if (p.with_check) out += `    WITH CHECK: ${p.with_check}\n`;
        out += "\n";
    }
    return out;
}

function formatAuthUsers(data: unknown): string {
    const rows = responseRows(data, authUserSchema);
    if (!rows.length) return "No users.";
    let out: string = "👥 Auth Users:\n\n";
    for (const u of rows) {
        out += `  ${u.email_confirmed_at ? "✅" : "⏳"} ${u.email} (${u.role})\n      ID: ${u.id}\n      Created: ${u.created_at}\n`;
        if (u.last_sign_in_at) out += `      Last login: ${u.last_sign_in_at}\n`;
        out += "\n";
    }
    return out;
}

function formatSingleUser(data: unknown): string {
    const user = responseRows(data, authUserSchema)[0];
    if (!user) return "User not found.";
    let out = `👤 ${user.email}\n  ID: ${user.id}\n  Role: ${user.role}\n  Phone: ${user.phone || "N/A"}\n`;
    out += `  Confirmed: ${user.email_confirmed_at || "Pending"}\n  Created: ${user.created_at}\n`;
    out += `  Last login: ${user.last_sign_in_at || "Never"}\n  SSO: ${user.is_sso_user ? "Yes" : "No"}\n`;
    if (user.raw_user_meta_data) out += `  Meta: ${JSON.stringify(user.raw_user_meta_data, null, 2)}\n`;
    return out;
}

function formatConnections(data: unknown): string {
    const rows = responseRows(data, Type.Object({
        pid: Type.Union([Type.String(), Type.Number()]),
        usename: Type.Union([Type.String(), Type.Null()]),
        client_addr: Type.Union([Type.String(), Type.Null()]),
        state: Type.Union([Type.String(), Type.Null()]),
        query: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }));
    if (!rows.length) return "No active connections.";
    let out = `🔗 Connections (${rows.length}):\n\n`;
    for (const c of rows) {
        out += `  [${c.pid}] ${c.usename}@${c.client_addr} | ${c.state}\n`;
        if (c.query && c.state === "active") out += `      ${c.query.substring(0, 100)}${c.query.length > 100 ? "..." : ""}\n`;
    }
    return out;
}

function formatDbStats(data: unknown): string {
    const rows = responseRows(data, Type.Object({
        schemaname: Type.String(), table_name: Type.String(),
        row_count: Type.Union([Type.Number(), Type.String()]),
        total_size: Type.String(), table_size: Type.String(), index_size: Type.String(),
    }));
    if (!rows.length) return "No stats.";
    let out: string = "📊 Stats:\n\n  Table                          | Rows      | Total      | Table      | Index\n  -------------------------------|-----------|------------|------------|----------\n";
    for (const t of rows) {
        out += `  ${`${t.schemaname}.${t.table_name}`.padEnd(30)} | ${String(t.row_count || 0).padStart(9)} | ${t.total_size.padStart(10)} | ${t.table_size.padStart(10)} | ${t.index_size.padStart(10)}\n`;
    }
    return out;
}

function formatMigrations(data: unknown): string {
    const rows = recordPayload(data)?.["rows"];
    if (!Array.isArray(rows)) return "No migrations.";
    if (!rows.length) return "No migrations.";
    return "📝 Migrations:\n\n" + rows.map((raw) => {
        const row = recordPayload(raw);
        return `  - ${String(row?.["version"] ?? "unknown")} (${String(row?.["applied_at"] ?? "unknown")})`;
    }).join("\n");
}

function generateTypeScriptTypes(data: unknown, schemas: string[]): string {
    const rawRows = recordPayload(data)?.["rows"];
    const rows = Array.isArray(rawRows) ? rawRows : [];
    const tables: Record<string, Record<string, { type: string; nullable: boolean }>> = {};
    for (const rawColumn of rows) {
        const column = recordPayload(rawColumn);
        if (typeof column?.["table_schema"] !== "string"
            || typeof column["table_name"] !== "string"
            || typeof column["column_name"] !== "string"
            || typeof column["data_type"] !== "string") continue;
        const key = `${column["table_schema"]}.${column["table_name"]}`;
        (tables[key] ??= {})[column["column_name"]] = {
            type: pgToTs(column["data_type"]),
            nullable: column["is_nullable"] === "YES",
        };
    }
    let out = `// Types from ${schemas.join(", ")} (information_schema)\n`;
    out += "// Compatibility snapshot, not a canonical database contract.\n";
    out += "// Use supacloud-db generate/check for source contracts and runtime decoders for trust boundaries.\n\n";
    for (const [key, cols] of Object.entries(tables)) {
        const tableName = key.split(".")[1];
        if (tableName === undefined) continue;
        const name = tableName.split(/[-_]+/).map((word) => {
            const first = word[0];
            return first === undefined ? "" : first.toUpperCase() + word.slice(1);
        }).join("");
        out += `export interface ${name} {\n`;
        for (const [col, info] of Object.entries(cols)) out += `  ${col}: ${info.type}${info.nullable ? " | null" : ""};\n`;
        out += "}\n\n";
    }
    return out;
}

function pgToTs(t: string): string {
    const m: Record<string, string> = {
        smallint: "number", integer: "number", real: "number", "double precision": "number",
        bigint: "bigint | string",
        numeric: "string", money: "string",
        boolean: "boolean",
        text: "string", "character varying": "string", character: "string", "character varying[]": "string[]",
        uuid: "string", name: "string", citext: "string",
        date: "string", time: "string", "time with time zone": "string",
        timestamp: "string", "timestamp with time zone": "string", timestamptz: "string",
        bytea: "Uint8Array",
        json: "unknown", jsonb: "unknown",
    };
    return m[t.toLowerCase()] || "unknown";
}

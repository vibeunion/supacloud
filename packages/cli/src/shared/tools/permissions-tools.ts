import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import { projectRefPathSegment } from "../project-ref";
import { optional, stringEnum, withDescription } from "../schema";
import type { ToolSchema } from "../schema";
import type { HttpTransport } from "../transports/http";
import { registerTool, type ToolResult, type ToolServer } from "../tool-server";

export interface PermissionToolsOptions {
    cwd: string;
    projectRef?: string;
    applicationId?: string;
    getHttp?: () => HttpTransport | undefined;
}

export interface PermissionManifestDocument {
    version: string;
    digest: string;
    permissions: string[];
    route_permissions?: Array<{ permission?: string; method?: string; path?: string }>;
}

export interface PermissionManifestIssue {
    code: string;
    message: string;
}

const PERMISSION_MANIFEST_FILE = "permissions.manifest.json";
const PERMISSION_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export const permissionsToolSchema: ToolSchema = {
    action: withDescription(stringEnum(["check", "sync"]), "Permission catalog action"),
    root: optional(Type.String(), "Project root containing generated/permissions.manifest.json"),
    manifest: optional(Type.String(), "Manifest path (default: <root>/generated/permissions.manifest.json)"),
    ref: optional(Type.String(), "Project ref (default: linked project)"),
    application_id: optional(Type.String(), "Application id for catalog registration"),
    dry_run: optional(Type.Boolean(), "[sync] Compare without registering the catalog"),
    strict: optional(Type.Boolean(), "[sync] Reject registration when warnings are returned"),
    format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
};

function textResult(text: string, isError = false): ToolResult {
    return { isError, content: [{ type: "text" as const, text }] };
}

function jsonResult(value: unknown, isError = false): ToolResult {
    return textResult(JSON.stringify(value, null, 2), isError);
}

function manifestDigest(version: string, permissions: string[]): string {
    return createHash("sha256")
        .update(JSON.stringify({ version, permissions }))
        .digest("hex");
}

function normalizeManifest(value: unknown): {
    manifest?: PermissionManifestDocument;
    issues: PermissionManifestIssue[];
} {
    const issues: PermissionManifestIssue[] = [];
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return { issues: [{ code: "MANIFEST_INVALID", message: "Manifest must be a JSON object" }] };
    }
    const record = value as Record<string, unknown>;
    const version = record.version;
    const digest = record.digest;
    const permissions = record.permissions;
    if (typeof version !== "string" || !version) {
        issues.push({ code: "MANIFEST_VERSION_INVALID", message: "Manifest version must be a non-empty string" });
    }
    if (typeof digest !== "string" || !PERMISSION_DIGEST_PATTERN.test(digest)) {
        issues.push({ code: "MANIFEST_DIGEST_INVALID", message: "Manifest digest must be a sha256 hex string" });
    }
    if (!Array.isArray(permissions) || permissions.some((item) => typeof item !== "string" || item.trim() !== item || !item)) {
        issues.push({ code: "MANIFEST_PERMISSIONS_INVALID", message: "Manifest permissions must be an array of non-empty strings" });
    }
    const routePermissions = record.route_permissions;
    if (routePermissions !== undefined && !Array.isArray(routePermissions)) {
        issues.push({ code: "MANIFEST_ROUTES_INVALID", message: "Manifest route_permissions must be an array" });
    }
    if (issues.length > 0) return { issues };

    const permissionList = permissions as string[];
    const seen = new Set<string>();
    for (const permission of permissionList) {
        if (seen.has(permission)) {
            issues.push({ code: "MANIFEST_DUPLICATE_PERMISSION", message: `Duplicate permission: ${permission}` });
        }
        seen.add(permission);
    }
    const sorted = [...permissionList].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    if (permissionList.some((permission, index) => permission !== sorted[index])) {
        issues.push({ code: "MANIFEST_UNSORTED", message: "Manifest permissions must be sorted" });
    }
    if (typeof version === "string" && typeof digest === "string") {
        const expected = manifestDigest(version, permissionList);
        if (expected !== digest) {
            issues.push({ code: "MANIFEST_DIGEST_MISMATCH", message: `Manifest digest mismatch: expected ${expected}` });
        }
    }
    if (Array.isArray(routePermissions)) {
        for (const [index, entry] of routePermissions.entries()) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
                issues.push({ code: "MANIFEST_ROUTE_INVALID", message: `route_permissions[${index}] must be an object` });
                continue;
            }
            const permission = (entry as { permission?: unknown }).permission;
            if (typeof permission !== "string" || !seen.has(permission)) {
                issues.push({
                    code: "MANIFEST_ROUTE_UNKNOWN_PERMISSION",
                    message: `route_permissions[${index}] references undeclared permission ${JSON.stringify(permission)}`,
                });
            }
        }
    }
    if (issues.length > 0) return { issues };
    return {
        issues,
        manifest: {
            version: version as string,
            digest: digest as string,
            permissions: permissionList,
            ...(Array.isArray(routePermissions)
                ? { route_permissions: routePermissions as PermissionManifestDocument["route_permissions"] }
                : {}),
        },
    };
}

export async function readPermissionManifest(
    manifestPath: string,
): Promise<{ manifest?: PermissionManifestDocument; issues: PermissionManifestIssue[] }> {
    let raw: string;
    try {
        raw = await readFile(manifestPath, "utf8");
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { issues: [{ code: "MANIFEST_NOT_FOUND", message: `Cannot read ${manifestPath}: ${message}` }] };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { issues: [{ code: "MANIFEST_JSON_INVALID", message: `Invalid JSON in ${manifestPath}: ${message}` }] };
    }
    return normalizeManifest(parsed);
}

function manifestPathFor(options: PermissionToolsOptions, args: Record<string, unknown>): string {
    const root = typeof args.root === "string" && args.root.trim()
        ? resolve(options.cwd, args.root.trim())
        : resolve(options.cwd);
    const manifest = typeof args.manifest === "string" && args.manifest.trim()
        ? resolve(root, args.manifest.trim())
        : join(root, "generated", PERMISSION_MANIFEST_FILE);
    return manifest;
}

function resolveProjectRef(options: PermissionToolsOptions, args: Record<string, unknown>): string {
    const candidate = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : options.projectRef;
    if (!candidate) {
        throw new Error("'ref' is required. Run `supacloud link` or pass --ref <project-ref>.");
    }
    return projectRefPathSegment(candidate, "Permissions");
}

function formatCheck(manifestPath: string, manifest: PermissionManifestDocument, issues: PermissionManifestIssue[]): string {
    const lines = [
        `manifest: ${manifestPath}`,
        `version: ${manifest.version}`,
        `digest: ${manifest.digest}`,
        `permissions: ${manifest.permissions.length}`,
        `route_bindings: ${manifest.route_permissions?.length ?? 0}`,
    ];
    for (const issue of issues) lines.push(`${issue.code}: ${issue.message}`);
    return lines.join("\n");
}

export function registerPermissionTools(server: ToolServer, options: PermissionToolsOptions): void {
    registerTool(server, "permissions", "Validate or sync the compiled permission manifest", permissionsToolSchema, async (args) => {
        const action = args.action;
        const manifestPath = manifestPathFor(options, args as Record<string, unknown>);
        const checked = await readPermissionManifest(manifestPath);
        if (checked.issues.length > 0 || !checked.manifest) {
            return action === "check" && args.format !== "json"
                ? textResult(formatCheck(manifestPath, { version: "", digest: "", permissions: [] }, checked.issues), true)
                : jsonResult({
                    ok: false,
                    action,
                    manifest: manifestPath,
                    issues: checked.issues,
                }, true);
        }
        const manifest = checked.manifest;
        if (action === "check") {
            return args.format === "json"
                ? jsonResult({
                    ok: true,
                    action,
                    manifest: manifestPath,
                    version: manifest.version,
                    digest: manifest.digest,
                    permissions: manifest.permissions.length,
                    route_bindings: manifest.route_permissions?.length ?? 0,
                    issues: [],
                })
                : textResult(formatCheck(manifestPath, manifest, []));
        }

        const http = options.getHttp?.();
        if (!http) {
            return jsonResult({
                ok: false,
                action,
                error: "PERMISSIONS_SYNC_REQUIRES_MANAGEMENT_CONTEXT",
                message: "Run `supacloud login` and `supacloud link` before syncing a permission catalog.",
            }, true);
        }
        let ref: string;
        try {
            ref = resolveProjectRef(options, args as Record<string, unknown>);
        } catch (error) {
            return jsonResult({
                ok: false,
                action,
                error: "PROJECT_REF_REQUIRED",
                message: error instanceof Error ? error.message : String(error),
            }, true);
        }
        const applicationId = typeof args.application_id === "string" && args.application_id.trim()
            ? args.application_id.trim()
            : options.applicationId;
        if (!applicationId) {
            return jsonResult({
                ok: false,
                action,
                error: "APPLICATION_ID_REQUIRED",
                message: "Pass --application_id <id> or bind the project to an application.",
            }, true);
        }
        const path = `/v1/projects/${ref}/rbac/catalogs/${encodeURIComponent(applicationId)}`;
        const current = await http.get(path);
        const currentData = current.ok && current.data && typeof current.data === "object"
            ? current.data as Record<string, unknown>
            : undefined;
        const dryRun = args.dry_run === true;
        if (dryRun) {
            return jsonResult({
                ok: true,
                action,
                dry_run: true,
                application_id: applicationId,
                manifest: {
                    version: manifest.version,
                    digest: manifest.digest,
                    permissions: manifest.permissions.length,
                },
                current: currentData
                    ? {
                        version: currentData.version ?? null,
                        digest: currentData.digest ?? null,
                        permissions: Array.isArray(currentData.permissions) ? currentData.permissions.length : 0,
                    }
                    : null,
                changed: !currentData || currentData.digest !== manifest.digest,
            });
        }
        const response = await http.put(path, {
            version: manifest.version,
            digest: manifest.digest,
            permissions: manifest.permissions,
            ...(args.strict === true ? { strict: true } : {}),
        });
        if (!response.ok) {
            return jsonResult({
                ok: false,
                action,
                application_id: applicationId,
                http_status: response.status,
                response: response.data,
            }, true);
        }
        return jsonResult({
            ok: true,
            action,
            application_id: applicationId,
            dry_run: false,
            response: response.data,
        });
    });
}

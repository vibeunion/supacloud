/**
 * Frontend Hosting — Compound tool (13→1)
 */
import { Type } from "typebox";
import { optional, stringEnum, withDescription } from "../schema";
import type { HttpResult, HttpTransport } from "../transports/http";
import { registerTool, type ToolServer } from "../tool-server";
import {
    getActiveFrontendRelease,
    getFrontendRelease,
    listFrontendReleases,
    pruneFrontendReleases,
    rollbackFrontendRelease,
    verifyFrontendRelease,
} from "./frontend-release-control";

function parseEnvironmentVariables(value: unknown): Record<string, string> | undefined {
    if (value === undefined) return undefined;
    const candidate: unknown = typeof value === "string" ? (() => {
        try { return JSON.parse(value) as unknown; }
        catch { throw new Error("'env_vars' must be a valid JSON object"); }
    })() : value;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        throw new Error("'env_vars' must be a JSON object");
    }
    const environment: Record<string, string> = {};
    for (const [name, entry] of Object.entries(candidate)) {
        if (typeof entry !== "string") throw new Error(`'env_vars.${name}' must be a string`);
        environment[name] = entry;
    }
    return environment;
}

export function registerFrontendTools(
    server: ToolServer,
    http: HttpTransport,
    options: { projectRef?: string } = {},
): void {
    const defaultRef = options.projectRef;
    registerTool(server,
        "frontend",
        `Frontend hosting and immutable prebuilt releases. Supports: static, react, vue, svelte, sveltekit, sveltekit-static, nextjs, nuxt, astro.
Actions: list, get, create, update, delete, build_logs, add_domain, remove_domain, set_env, list_frameworks, list_records, list_releases, get_active_release, get_release, verify_release, rollback, prune_releases. Publish with supacloud deploy.`,
        {
            action: withDescription(stringEnum([
                "list", "get", "create", "update", "delete",
                "build_logs",
                "add_domain", "remove_domain", "set_env",
                "list_frameworks", "list_records",
                "list_releases", "get_active_release", "get_release", "verify_release", "rollback",
                "prune_releases",
            ]), "Action"),
            ref: optional(Type.String(), "Project ref"),
            id: optional(Type.String(), "Deployment ID"),
            // create/update params
            name: optional(Type.String(), "[create] Deployment name"),
            framework: optional(Type.String(), "[create] Framework (static|react|vue|svelte|sveltekit|sveltekit-static|nextjs|nuxt|astro)"),
            domain: optional(Type.String(), "[create/update/add_domain/remove_domain] Custom domain"),
            build_command: optional(Type.String(), "[create/update] Build command override"),
            output_dir: optional(Type.String(), "[create/update] Output directory override"),
            install_command: optional(Type.String(), "[create/update] Install command override"),
            node_version: optional(Type.String(), "[create/update] Node.js version"),
            health_check_path: optional(Type.String(), "[create/update] SSR readiness path (default: /)"),
            https_redirect: optional(Type.Boolean(), "[create/update] Redirect this site from HTTP to HTTPS (default: true)"),
            env_vars: optional(Type.Union([
                Type.Record(Type.String(), Type.String()),
                Type.String({ minLength: 2, maxLength: 262_144 }),
            ]), "[create/update/set_env] JSON object, for example {\"VITE_API_URL\":\"https://...\"}"),
            release_id: optional(Type.String(), "[get_release] SHA-256 release ID; [rollback] optional, defaults to journal-verified previous release"),
            cursor: optional(Type.String(), "[list_releases] Last release SHA-256 cursor"),
            limit: optional(Type.Number(), "[list_releases] Page size, 1-100 (default 50)"),
            keep: optional(Type.Number(), "[prune_releases] Number of newest immutable releases to retain (1-1000)"),
            apply: optional(Type.Boolean(), "[prune_releases] Delete obsolete releases; omit for dry-run preview"),
        },
        async (args) => {
            const {
                action, id, name, framework, domain, build_command, output_dir, install_command,
                node_version, health_check_path, https_redirect, env_vars, release_id, cursor, limit,
                keep, apply,
            } = args;
            const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref : defaultRef;
            const need: <T>(field: string, value: T) => asserts value is NonNullable<T> = (field, value) => {
                if (value === undefined || value === null || value === "") throw new Error(`'${field}' required for '${action}'`);
            };
            const environment = parseEnvironmentVariables(env_vars);
            const ok = (res: HttpResult<unknown>) => res.ok ? JSON.stringify(res.data, null, 2) : `❌ Failed (${res.status}): ${JSON.stringify(res.data)}`;

            let text: string;
            switch (action) {
                case "list":
                    need("ref", ref);
                    text = ok(await http.get(`/v1/projects/${ref}/frontend/deployments`));
                    break;
                case "get":
                    need("ref", ref); need("id", id);
                    text = ok(await http.get(`/v1/projects/${ref}/frontend/deployments/${id}`));
                    break;
                case "create":
                    need("ref", ref); need("name", name); need("framework", framework);
                    text = ok(await http.post(`/v1/projects/${ref}/frontend/deployments`, {
                        name, framework, domain, build_command, output_dir, install_command, node_version, health_check_path, https_redirect, env_vars: environment,
                    }));
                    break;
                case "update":
                    need("ref", ref); need("id", id);
                    text = ok(await http.patch(`/v1/projects/${ref}/frontend/deployments/${id}`, {
                        name, domain, build_command, output_dir, install_command, node_version, health_check_path, https_redirect, env_vars: environment,
                    }));
                    break;
                case "delete":
                    need("ref", ref); need("id", id);
                    text = (await http.delete(`/v1/projects/${ref}/frontend/deployments/${id}`)).ok ? `✅ Deleted` : `❌ Failed`;
                    break;
                case "build_logs":
                    need("ref", ref); need("id", id);
                    const lr = await http.get(`/v1/projects/${ref}/frontend/deployments/${id}/logs`);
                    text = lr.ok
                        ? (typeof lr.data === "object" && lr.data !== null && "logs" in lr.data
                            && typeof lr.data.logs === "string" ? lr.data.logs : "(no logs)")
                        : `❌ Failed (${lr.status})`;
                    break;
                case "add_domain":
                    need("ref", ref); need("id", id); need("domain", domain);
                    text = (await http.post(`/v1/projects/${ref}/frontend/deployments/${id}/domains`, { domain })).ok
                        ? `✅ Domain ${domain} added` : `❌ Failed`;
                    break;
                case "remove_domain":
                    need("ref", ref); need("id", id); need("domain", domain);
                    text = (await http.delete(`/v1/projects/${ref}/frontend/deployments/${id}/domains/${domain}`)).ok
                        ? `✅ Domain ${domain} removed` : `❌ Failed`;
                    break;
                case "set_env":
                    need("ref", ref); need("id", id); need("env_vars", environment);
                    text = (await http.put(`/v1/projects/${ref}/frontend/deployments/${id}/env`, { env_vars: environment })).ok
                        ? `✅ Set ${Object.keys(environment).length} env vars` : `❌ Failed`;
                    break;
                case "list_frameworks":
                    text = ok(await http.get("/v1/projects/_/frontend/frameworks"));
                    break;
                case "list_records":
                    need("ref", ref); need("id", id);
                    text = ok(await http.get(`/v1/projects/${ref}/frontend/deployments/${id}/records`));
                    break;
                case "list_releases":
                    need("ref", ref); need("id", id);
                    return listFrontendReleases(http, ref, id, cursor, limit);
                case "get_release":
                    need("ref", ref); need("id", id); need("release_id", release_id);
                    return getFrontendRelease(http, ref, id, release_id);
                case "get_active_release":
                    need("ref", ref); need("id", id);
                    return getActiveFrontendRelease(http, ref, id);
                case "verify_release":
                    need("ref", ref); need("id", id);
                    return verifyFrontendRelease(http, ref, id);
                case "rollback":
                    need("ref", ref); need("id", id);
                    return rollbackFrontendRelease(http, ref, id, release_id);
                case "prune_releases":
                    need("ref", ref); need("id", id); need("keep", keep);
                    return pruneFrontendReleases(http, ref, id, keep, apply === true);
                default: text = `❌ Unknown action`;
            }
            return { content: [{ type: "text" as const, text }] };
        }
    );
}

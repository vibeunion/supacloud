import { resolve } from "node:path";
import { Type } from "typebox";
import { optional, stringEnum, withDescription } from "../schema";
import { registerTool, type ToolResult, type ToolServer } from "@supacloud/cli/tool-runtime";
import {
    adminHostStoreFilePath,
    findStoredAdminHost,
    isValidSshHostFingerprint,
    readAdminHostStore,
    removeAdminHostProfile,
    saveAdminHostProfile,
    setDefaultAdminHost,
} from "../host-store";

export interface AdminHostToolOptions {
    env?: NodeJS.ProcessEnv;
}

function textResult(text: string, isError = false): ToolResult {
    return { isError, content: [{ type: "text", text }] };
}

function jsonResult(value: unknown, isError = false): ToolResult {
    return textResult(JSON.stringify(value, null, 2), isError);
}

export function registerAdminHostTools(server: ToolServer, options: AdminHostToolOptions = {}): void {
    const env = options.env ?? process.env;
    registerTool(
        server,
        "host",
        "Manage persistent SSH target profiles (~/.config/supacloud/admin-hosts.json) to avoid repeating SUPACLOUD_HOST and fingerprint env vars.",
        {
            action: withDescription(stringEnum(["add", "list", "use", "remove"]), "Host store action"),
            name: optional(Type.String(), "[add/use/remove] Host profile alias (e.g. prod, staging)"),
            host: optional(Type.String(), "[add] Server hostname or IP"),
            user: optional(Type.String(), "[add] SSH username (default: root)"),
            port: optional(Type.Integer({ minimum: 1, maximum: 65535 }), "[add] SSH port (default: 22)"),
            key: optional(Type.String(), "[add] Path to SSH private key"),
            fingerprint: optional(Type.String(), "[add] OpenSSH SHA256 host fingerprint (SHA256:...)"),
            environment: optional(Type.String(), "[add] Optional environment binding (test, staging, production)"),
            format: optional(stringEnum(["text", "json"]), "Output format (default: text)"),
        },
        async (args) => {
            const action = String(args.action ?? "");
            const json = args.format === "json";

            switch (action) {
                case "add": {
                    const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : "";
                    const host = typeof args.host === "string" && args.host.trim() ? args.host.trim() : "";
                    const fingerprint = typeof args.fingerprint === "string" && args.fingerprint.trim()
                        ? args.fingerprint.trim()
                        : "";
                    if (!name) throw new Error("'name' is required for host add (e.g. `supacloud-admin host add prod --host ... --fingerprint SHA256:...`)");
                    if (!host) throw new Error("'host' is required for host add");
                    if (/[\r\n\0]/.test(host) || host.includes("@")) {
                        throw new Error("Invalid SSH host; specify hostname or IP without user@");
                    }
                    if (!fingerprint || !isValidSshHostFingerprint(fingerprint)) {
                        throw new Error("Valid OpenSSH host fingerprint required (--fingerprint SHA256:...)");
                    }
                    const sshUser = typeof args.user === "string" && args.user.trim() ? args.user.trim() : "root";
                    const sshPort = typeof args.port === "number" ? args.port : 22;
                    const sshKey = typeof args.key === "string" && args.key.trim()
                        ? resolve(args.key.trim())
                        : undefined;
                    const environment = typeof args.environment === "string" && args.environment.trim()
                        ? args.environment.trim()
                        : undefined;

                    const saved = saveAdminHostProfile(name, {
                        host,
                        sshUser,
                        sshPort,
                        ...(sshKey ? { sshKey } : {}),
                        sshHostFingerprint: fingerprint,
                        ...(environment ? { environment } : {}),
                        updatedAt: new Date().toISOString(),
                    }, env, true);
                    const payload = {
                        ok: true,
                        name: saved.hostName,
                        host,
                        sshUser,
                        sshPort,
                        fingerprint,
                        ...(environment ? { environment } : {}),
                        file: saved.path,
                    };
                    return json
                        ? jsonResult(payload)
                        : textResult(`✅ Saved SSH host '${saved.hostName}' (${sshUser}@${host}:${sshPort}) in ${saved.path}`);
                }
                case "list": {
                    const store = readAdminHostStore(env);
                    const file = adminHostStoreFilePath(env);
                    const hosts = Object.entries(store.hosts).map(([name, profile]) => ({
                        name,
                        default: store.defaultHost === name,
                        host: profile.host,
                        sshUser: profile.sshUser,
                        sshPort: profile.sshPort,
                        hasKey: Boolean(profile.sshKey),
                        fingerprint: profile.sshHostFingerprint,
                        environment: profile.environment ?? null,
                    }));
                    if (json) return jsonResult({ ok: true, file, defaultHost: store.defaultHost ?? null, hosts });
                    if (hosts.length === 0) {
                        return textResult("No saved SSH hosts found. Add one with `supacloud-admin host add prod --host <ip> --fingerprint SHA256:...`.");
                    }
                    const active = findStoredAdminHost(env, { allowDefaultFallback: true });
                    return textResult([
                        `Saved SSH hosts (${file}):`,
                        ...hosts.map((h) => `${h.name === active?.hostName ? "*" : " "} ${h.name}  ${h.sshUser}@${h.host}:${h.sshPort}${h.environment ? ` [${h.environment}]` : ""}`),
                    ].join("\n"));
                }
                case "use": {
                    const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : "";
                    if (!name) throw new Error("'name' is required for host use");
                    const updated = setDefaultAdminHost(name, env);
                    return json
                        ? jsonResult({ ok: true, defaultHost: updated.hostName, file: updated.path })
                        : textResult(`✅ Default SSH host set to '${updated.hostName}'`);
                }
                case "remove": {
                    const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : "";
                    if (!name) throw new Error("'name' is required for host remove");
                    const res = removeAdminHostProfile(name, env);
                    if (!res.removed) {
                        return textResult(`No saved SSH host named '${name}' was found.`, true);
                    }
                    return json
                        ? jsonResult({ ok: true, removed: true, name, file: res.path })
                        : textResult(`✅ Removed saved SSH host '${name}'`);
                }
                default:
                    return textResult(`❌ Unknown action: ${action}`, true);
            }
        },
    );
}

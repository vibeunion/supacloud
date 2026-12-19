import * as p from "@clack/prompts";
import { config } from "../config";

const API_URL = config.supacloudApiUrl;
const SAFE_PROJECT_REF_PATTERN = /^[a-z0-9-]{1,20}$/;

export const HOST_PROJECT_SERVICE_NAMES = [
    "postrust",
    "gotrue",
    "dataplane",
    "storage",
    "postgresql",
    "realtime",
    "gateway",
] as const;

export type HostProjectServiceName = typeof HOST_PROJECT_SERVICE_NAMES[number];

export const HOST_PROJECT_SERVICE_ACTIONS: Record<
    HostProjectServiceName,
    readonly string[]
> = {
    postrust: ["start", "stop", "restart", "pause", "resume", "status"],
    gotrue: ["start", "stop", "restart", "status"],
    dataplane: ["start", "stop", "restart", "pause", "status"],
    storage: ["start", "stop", "restart"],
    postgresql: ["start", "stop", "restart"],
    realtime: ["start", "stop", "restart"],
    gateway: ["start", "stop", "restart"],
};

export interface ParsedProjectServiceCliArgs {
    ref: string;
    service: HostProjectServiceName;
    action: string;
    json: boolean;
}

export function normalizeHostProjectServiceName(raw: string): HostProjectServiceName {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "rest") return "postrust";
    if (normalized === "auth") return "gotrue";
    if (normalized === "edge-gateway" || normalized === "pingap") return "gateway";
    if ((HOST_PROJECT_SERVICE_NAMES as readonly string[]).includes(normalized)) {
        return normalized as HostProjectServiceName;
    }
    throw new Error(
        `Unsupported service '${raw}'. Expected one of: ${HOST_PROJECT_SERVICE_NAMES.join(", ")}`,
    );
}

export function parseProjectServiceCliArgs(
    args: readonly string[],
): ParsedProjectServiceCliArgs {
    let json = false;
    const positional: string[] = [];

    for (const arg of args) {
        if (arg === "--json") {
            json = true;
            continue;
        }
        if (arg.startsWith("-")) {
            throw new Error(`Unknown flag '${arg}' for 'supacloud project service'`);
        }
        positional.push(arg);
    }

    const [ref, rawService, rawAction] = positional;
    if (!ref || !rawService || !rawAction || positional.length > 3) {
        throw new Error(
            "Usage: supacloud project service <ref> <postrust|gotrue|dataplane|storage|postgresql|realtime|gateway> <start|stop|restart|pause|resume|status> [--json]",
        );
    }
    if (!SAFE_PROJECT_REF_PATTERN.test(ref)) {
        throw new Error(`Invalid project ref '${ref}'`);
    }

    const service = normalizeHostProjectServiceName(rawService);
    const action = rawAction.trim().toLowerCase();
    const allowedActions = HOST_PROJECT_SERVICE_ACTIONS[service];
    if (!allowedActions.includes(action)) {
        throw new Error(
            `Action '${rawAction}' is not supported for service '${service}'. Supported: ${allowedActions.join(", ")}`,
        );
    }

    return { ref, service, action, json };
}

async function getMasterToken(): Promise<string> {
    if (config.masterToken && config.masterToken !== "dev-master-token") {
        return config.masterToken;
    }
    console.error("Error: MASTER_TOKEN environment variable is required");
    console.error("Set it with: export MASTER_TOKEN=your-token");
    process.exit(1);
}

let cachedToken: string | null = null;

function resolveProjectUrl(project: Record<string, unknown>, key: "api" | "studio"): string {
    const nested = project[key];
    if (nested && typeof nested === "object") {
        const nestedUrl = (nested as Record<string, unknown>).url;
        if (typeof nestedUrl === "string" && nestedUrl.trim()) {
            return nestedUrl;
        }
    }

    for (const flatKey of [`${key}_url`, `${key}Url`] as const) {
        const value = project[flatKey];
        if (typeof value === "string" && value.trim()) {
            return value;
        }
    }

    return "";
}

function printProjectUrls(project: Record<string, unknown>): void {
    const apiUrl = resolveProjectUrl(project, "api");
    const studioUrl = resolveProjectUrl(project, "studio");
    console.log(`     API: ${apiUrl || "N/A"}`);
    console.log(`     Studio: ${studioUrl || "N/A"}`);
}

async function apiRequest(method: string, path: string, body?: unknown) {
    if (!cachedToken) {
        cachedToken = await getMasterToken();
    }
    const response = await fetch(`${API_URL}${path}`, {
        method,
        headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${cachedToken}`,
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
        const error = await response.text();
        throw new Error(`API error: ${response.status} - ${error}`);
    }
    return response.json();
}

export async function handleProjectCreate(args: string[]) {
    p.intro("🚀 Creating a new SupaCloud project...");

    const nameIndex = args.indexOf("--name");
    const domainIndex = args.indexOf("--domain");
    const regionIndex = args.indexOf("--region");

    const name = nameIndex !== -1 ? args[nameIndex + 1] : undefined;
    const domain = domainIndex !== -1 ? args[domainIndex + 1] : undefined;
    const region = regionIndex !== -1 ? args[regionIndex + 1] : undefined;

    let projectName: string | undefined = name;
    let projectDomain: string | undefined = domain;
    const projectRegion: string | undefined = region;

    if (!projectName) {
        const input = await p.text({
            message: "Enter project name:",
            placeholder: "my-project",
            validate: (value) => {
                if (!value || value.length < 1) return "Project name is required";
                if (value.length > 100) return "Project name must be less than 100 characters";
            },
        });
        if (typeof input === "symbol" || p.isCancel(input)) {
            p.cancel("Operation cancelled");
            process.exit(0);
        }
        projectName = input;
    }

    if (!projectDomain) {
        const useCustomDomain = await p.confirm({
            message: "Do you want to use a custom domain?",
            initialValue: false,
        });
        if (p.isCancel(useCustomDomain)) {
            p.cancel("Operation cancelled");
            process.exit(0);
        }
        if (useCustomDomain) {
            const input = await p.text({
                message: "Enter custom domain (e.g., example.com):",
                placeholder: "example.com",
                validate: (value) => {
                    if (!value) return "Domain is required";
                    if (!/^[a-z0-9.-]+$/.test(value)) return "Invalid domain format";
                },
            });
            if (typeof input === "symbol" || p.isCancel(input)) {
                p.cancel("Operation cancelled");
                process.exit(0);
            }
            projectDomain = input;
        }
    }

    const s = p.spinner();
    s.start("Creating project...");

    try {
        const body: Record<string, string> = { name: projectName! };
        if (projectDomain) body.domain = projectDomain;
        if (projectRegion) body.region = projectRegion;

        const result = await apiRequest("POST", "/v1/projects", body);
        s.stop("Project created successfully!");

        p.log.success(`Project: ${result.name}`);
        p.log.info(`Ref: ${result.ref}`);
        p.log.info(`Status: ${result.status}`);
        const projectRecord = result as Record<string, unknown>;
        p.log.info(`API URL: ${resolveProjectUrl(projectRecord, "api") || "N/A"}`);
        p.log.info(`Studio URL: ${resolveProjectUrl(projectRecord, "studio") || "N/A"}`);

        console.log("\n  API credentials (shown once):");
        console.log(`  Publishable key: ${result.publishable_key}`);
        console.log(`  Secret key: ${result.secret_key}`);
        console.log(`  Legacy anon key: ${result.anon_key}`);
        console.log(`  Legacy service_role key: ${result.service_role_key}`);
        console.log("");

        p.outro("✅ Project creation initiated. Store the secret credentials now; they will be masked later.");
    } catch (error: unknown) {
        s.stop("Failed to create project");
        p.log.error((error instanceof Error ? error.message : String(error)));
        process.exit(1);
    }
}

export async function handleProjectList() {
    p.intro("📋 Listing all SupaCloud projects...");

    const s = p.spinner();
    s.start("Fetching projects...");

    try {
        const result = await apiRequest("GET", "/v1/projects");
        s.stop(`Found ${result.length} project(s)`);

        if (result.length === 0) {
            p.log.info("No projects found. Create one with 'supacloud project create'");
        } else {
            console.log("\n");
            for (const project of result) {
                const projectRecord = project as Record<string, unknown>;
                console.log(`  📦 ${String(projectRecord.name ?? "")} (${String(projectRecord.ref ?? "")})`);
                console.log(`     Status: ${String(projectRecord.status ?? "")}`);
                printProjectUrls(projectRecord);
                console.log("");
            }
        }

        p.outro("Done");
    } catch (error: unknown) {
        s.stop("Failed to fetch projects");
        p.log.error((error instanceof Error ? error.message : String(error)));
        process.exit(1);
    }
}

export async function handleProjectGet(ref: string) {
    p.intro(`🔍 Getting project details: ${ref}`);

    const s = p.spinner();
    s.start("Fetching project...");

    try {
        const result = await apiRequest("GET", `/v1/projects/${ref}`);
        s.stop("Project found");

        console.log("\n");
        console.log(`  Name: ${result.name}`);
        console.log(`  Ref: ${result.ref}`);
        console.log(`  Status: ${result.status}`);
        console.log(`  Region: ${result.region}`);
        console.log(`  Created: ${result.created_at}`);
        const projectRecord = result as Record<string, unknown>;
        console.log(`  API URL: ${resolveProjectUrl(projectRecord, "api") || "N/A"}`);
        console.log(`  Studio URL: ${resolveProjectUrl(projectRecord, "studio") || "N/A"}`);
        console.log(`  Database: ${String((projectRecord.database as Record<string, unknown> | undefined)?.name ?? "")}`);
        console.log("");

        p.outro("Done");
    } catch (error: unknown) {
        s.stop("Failed to fetch project");
        p.log.error((error instanceof Error ? error.message : String(error)));
        process.exit(1);
    }
}

export async function handleProjectDelete(ref: string, args: string[]) {
    p.intro(`🗑️ Deleting project: ${ref}`);

    const skipConfirm = args.includes("--yes") || args.includes("-y");

    if (!skipConfirm) {
        const confirm = await p.confirm({
            message: `Are you sure you want to delete project ${ref}? This action cannot be undone.`,
            initialValue: false,
        });

        if (p.isCancel(confirm) || !confirm) {
            p.cancel("Operation cancelled");
            process.exit(0);
        }
    }

    const s = p.spinner();
    s.start("Deleting project...");

    try {
        await apiRequest("DELETE", `/v1/projects/${ref}`);
        s.stop("Project deletion initiated");

        p.outro(`✅ Project ${ref} is being deleted. Resources will be cleaned up shortly.`);
    } catch (error: unknown) {
        s.stop("Failed to delete project");
        p.log.error((error instanceof Error ? error.message : String(error)));
        process.exit(1);
    }
}

export async function handleProjectPause(ref: string) {
    p.intro(`⏸️ Pausing project: ${ref}`);

    const s = p.spinner();
    s.start("Pausing project...");

    try {
        await apiRequest("POST", `/v1/projects/${ref}/pause`);
        s.stop("Project paused");

        p.outro(`✅ Project ${ref} is now paused`);
    } catch (error: unknown) {
        s.stop("Failed to pause project");
        p.log.error((error instanceof Error ? error.message : String(error)));
        process.exit(1);
    }
}

export async function handleProjectRestore(ref: string) {
    p.intro(`▶️ Restoring project: ${ref}`);

    const s = p.spinner();
    s.start("Restoring project...");

    try {
        await apiRequest("POST", `/v1/projects/${ref}/restore`);
        s.stop("Project restored");

        p.outro(`✅ Project ${ref} is now active`);
    } catch (error: unknown) {
        s.stop("Failed to restore project");
        p.log.error((error instanceof Error ? error.message : String(error)));
        process.exit(1);
    }
}

export async function handleProjectRestart(ref: string) {
    p.intro(`🔄 Restarting project: ${ref}`);

    const s = p.spinner();
    s.start("Restarting project...");

    try {
        await apiRequest("POST", `/v1/projects/${ref}/restart`);
        s.stop("Project restart initiated");

        p.outro(`✅ Project ${ref} is restarting`);
    } catch (error: unknown) {
        s.stop("Failed to restart project");
        p.log.error((error instanceof Error ? error.message : String(error)));
        process.exit(1);
    }
}

export async function handleProjectServiceControl(args: string[]) {
    let parsed: ParsedProjectServiceCliArgs;
    try {
        parsed = parseProjectServiceCliArgs(args);
    } catch (error: unknown) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    }

    const encodedRef = encodeURIComponent(parsed.ref);
    const encodedService = encodeURIComponent(parsed.service);
    const encodedAction = encodeURIComponent(parsed.action);

    if (!parsed.json) {
        p.intro(`🔧 Project service control: ${parsed.ref} (${parsed.service} -> ${parsed.action})`);
    }
    const s = parsed.json ? null : p.spinner();
    s?.start(`Executing ${parsed.action} on ${parsed.service}...`);

    try {
        const result = await apiRequest(
            "POST",
            `/v1/projects/${encodedRef}/services/${encodedService}/${encodedAction}`,
        ) as Record<string, unknown>;
        s?.stop(String(result.message || `${parsed.service} ${parsed.action} completed`));

        if (parsed.json) {
            console.log(JSON.stringify(result, null, 2));
        } else {
            const runtime = result.runtime && typeof result.runtime === "object"
                ? result.runtime as Record<string, unknown>
                : null;
            if (runtime) {
                console.log("");
                console.log(`  Unit:    ${String(runtime.unit ?? "N/A")}`);
                console.log(`  Desired: ${String(runtime.desired ?? "N/A")}`);
                console.log(`  Actual:  ${String(runtime.actual ?? "N/A")}`);
                console.log(`  Health:  ${String(runtime.health ?? "N/A")}`);
                if (runtime.port !== undefined && runtime.port !== null) {
                    console.log(`  Port:    ${String(runtime.port)}`);
                }
                if (typeof runtime.active_data_plane === "string") {
                    console.log(`  Active Data Plane: ${runtime.active_data_plane}`);
                }
                if (typeof runtime.runtime_mode === "string") {
                    console.log(`  Auth Mode: ${runtime.runtime_mode}${typeof runtime.managed_by_ref === "string" ? ` (owner: ${runtime.managed_by_ref})` : ""}`);
                }
                console.log("");
            }
            p.outro(result.success === false ? `❌ ${parsed.service} ${parsed.action} failed` : "Done");
        }

        if (result.success === false) {
            process.exit(1);
        }
    } catch (error: unknown) {
        s?.stop(`Failed to ${parsed.action} ${parsed.service}`);
        const message = error instanceof Error ? error.message : String(error);
        if (parsed.json) {
            console.error(JSON.stringify({ ok: false, error: message }));
        } else {
            p.log.error(message);
        }
        process.exit(1);
    }
}

export async function handleProjectServices(ref: string, args: string[] = []) {
    if (!SAFE_PROJECT_REF_PATTERN.test(ref)) {
        console.error(`Error: Invalid project ref '${ref}'`);
        process.exit(1);
    }
    const json = args.includes("--json");
    const s = json ? null : p.spinner();
    if (!json) p.intro(`🩺 Project services: ${ref}`);
    s?.start("Fetching service statuses...");
    try {
        const result = await apiRequest(
            "GET",
            `/v1/projects/${encodeURIComponent(ref)}/services`,
        ) as Array<Record<string, unknown>>;
        s?.stop(`Retrieved ${result.length} service(s)`);
        if (json) {
            console.log(JSON.stringify({ project_ref: ref, services: result }, null, 2));
            return;
        }
        console.log("");
        for (const item of result) {
            console.log(`  • ${String(item.id ?? "")}: ${String(item.status ?? "")}${item.unit ? ` (${String(item.unit)})` : ""}`);
        }
        console.log("");
        p.outro("Done");
    } catch (error: unknown) {
        s?.stop("Failed to fetch project services");
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

export async function handleProjectRuntimeSnapshot(ref: string, args: string[] = []) {
    if (!SAFE_PROJECT_REF_PATTERN.test(ref)) {
        console.error(`Error: Invalid project ref '${ref}'`);
        process.exit(1);
    }
    const json = args.includes("--json");
    const s = json ? null : p.spinner();
    if (!json) p.intro(`📸 Project runtime snapshot: ${ref}`);
    s?.start("Attesting live runtime state...");
    try {
        const snapshot = await apiRequest(
            "GET",
            `/v1/projects/${encodeURIComponent(ref)}/runtime-snapshot`,
        ) as Record<string, unknown>;
        s?.stop("Runtime snapshot captured");
        if (json) {
            console.log(JSON.stringify(snapshot, null, 2));
            return;
        }
        const postrust = (snapshot.postrust ?? {}) as Record<string, unknown>;
        const secrets = (snapshot.secrets ?? {}) as Record<string, unknown>;
        console.log("");
        console.log(`  Postrust State:    ${String(postrust.attestation_state ?? "N/A")} (matches_desired=${String(postrust.matches_desired)})`);
        console.log(`  Postrust Health:   ${String(postrust.actual ?? "N/A")} / ${String(postrust.health ?? "N/A")} (${String(postrust.unit ?? "")})`);
        console.log(`  Desired Spec Rev:  ${String(postrust.desired_revision ?? "N/A")}`);
        console.log(`  Loaded Spec Rev:   ${String(postrust.loaded_revision ?? "null")}`);
        console.log(`  Secrets State:     ${String(secrets.load_state ?? "N/A")} (matches_desired=${String(secrets.matches_desired)})`);
        console.log("");
        p.outro("Done");
    } catch (error: unknown) {
        s?.stop("Failed to capture runtime snapshot");
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

export async function handleProjectKeys(ref: string) {
    p.intro(`🔑 Getting API keys for project: ${ref}`);

    const s = p.spinner();
    s.start("Fetching API keys...");

    try {
        const result = await apiRequest("GET", `/v1/projects/${ref}/api-keys`) as Array<{
            name: string;
            api_key: string;
        }>;
        s.stop("API keys retrieved");

        const keys = Object.fromEntries(result.map((item) => [item.name, item.api_key]));

        console.log("\n");
        console.log(`  publishable key: ${keys.publishable || ""}`);
        console.log(`  secret key: ${keys.secret || "********"}`);
        console.log(`  legacy anon key: ${keys.anon || ""}`);
        console.log(`  legacy service_role key: ${keys.service_role || "********"}`);
        console.log("");

        p.outro("⚠️ Keep these keys secure!");
    } catch (error: unknown) {
        s.stop("Failed to fetch API keys");
        p.log.error((error instanceof Error ? error.message : String(error)));
        process.exit(1);
    }
}

export async function handleProjectRotateKeys(ref: string, args: string[]) {
    p.intro(`🔄 Rotating API keys for project: ${ref}`);

    const skipConfirm = args.includes("--yes") || args.includes("-y");

    if (!skipConfirm) {
        const confirm = await p.confirm({
            message: `Are you sure you want to rotate API keys for ${ref}? Existing keys will stop working.`,
            initialValue: false,
        });

        if (p.isCancel(confirm) || !confirm) {
            p.cancel("Operation cancelled");
            process.exit(0);
        }
    }

    const s = p.spinner();
    s.start("Rotating API keys...");

    try {
        const result = await apiRequest("POST", `/v1/projects/${ref}/api-keys/rotate`);
        s.stop("API keys rotated");

        console.log("\n");
        console.log(`  New anon key: ${result.anon_key}`);
        console.log(`  New service_role key: ${result.service_role_key || "********"}`);
        console.log("");

        p.outro("✅ Legacy JWT API keys have been rotated. Existing user sessions and legacy keys are revoked.");
    } catch (error: unknown) {
        s.stop("Failed to rotate API keys");
        p.log.error((error instanceof Error ? error.message : String(error)));
        process.exit(1);
    }
}

export async function handleProjectRotateOpaqueKeys(ref: string, args: string[]) {
    p.intro(`🔄 Rotating opaque API keys for project: ${ref}`);

    const skipConfirm = args.includes("--yes") || args.includes("-y");
    if (!skipConfirm) {
        const confirm = await p.confirm({
            message: `Rotate the Publishable and Secret keys for ${ref}? Legacy JWT sessions will remain valid.`,
            initialValue: false,
        });
        if (p.isCancel(confirm) || !confirm) {
            p.cancel("Operation cancelled");
            process.exit(0);
        }
    }

    const s = p.spinner();
    s.start("Rotating opaque API keys...");
    try {
        const result = await apiRequest("POST", `/v1/projects/${ref}/api-keys/rotate-opaque`);
        s.stop("Opaque API keys rotated");
        console.log("\n");
        console.log(`  New publishable key: ${result.publishable_key}`);
        console.log(`  New secret key (shown once): ${result.secret_key}`);
        console.log("");
        p.outro("✅ Opaque API keys rotated without changing JWT_SECRET or legacy JWT keys.");
    } catch (error: unknown) {
        s.stop("Failed to rotate opaque API keys");
        p.log.error((error instanceof Error ? error.message : String(error)));
        process.exit(1);
    }
}

export function printProjectHelp() {
    console.log(`
    SupaCloud Project Management CLI
    
    Usage:
      supacloud project create [--name <name>] [--domain <domain>] [--region <region>]
                              Create a new project
      supacloud project list    List all projects
      supacloud project get <ref>    Get project details
      supacloud project services <ref> [--json]
                              List project service statuses
      supacloud project runtime-snapshot <ref> [--json]
                              Capture 4D attested runtime snapshot
      supacloud project service <ref> <service> <action> [--json]
                              Control a single service (postrust|gotrue|dataplane|storage|postgresql|realtime|gateway)
      supacloud project delete <ref> [--yes] Delete a project
      supacloud project pause <ref>  Pause a project
      supacloud project restore <ref> Restore a paused project
      supacloud project restart <ref> Restart a project
      supacloud project keys <ref>   Get API keys
      supacloud project rotate-keys <ref> [--yes] Rotate legacy JWT API keys
      supacloud project rotate-opaque-keys <ref> [--yes]
                              Rotate Publishable/Secret keys only
    
    Options:
      --name <name>     Project name
      --domain <domain> Custom domain (e.g., example.com)
                        API will be at api.<domain>, Studio at studio.<domain>
      --region <region> Project region (default: local)
      --json            Emit machine-readable JSON output
      --yes, -y         Skip confirmation prompts
    
    Examples:
      supacloud project create --name myapp --domain example.com
      supacloud project service abcdefghijklmnopqrst postrust restart
      supacloud project service abcdefghijklmnopqrst gotrue status --json
      supacloud project delete abc123 --yes
  `);
}

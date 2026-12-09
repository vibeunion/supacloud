export const MANAGEMENT_PROCESS_ROLES = ["all", "api", "worker"] as const;
export type ManagementProcessRole = (typeof MANAGEMENT_PROCESS_ROLES)[number];

export interface ProcessRoleCapabilities {
  role: ManagementProcessRole;
  runHttpServer: boolean;
  runHeavyWorkers: boolean;
  runControlReconcilers: boolean;
  runWorkerHealthServer: boolean;
}

let activeProcessRole: ManagementProcessRole = "all";

export function getActiveProcessRole(): ManagementProcessRole {
  return activeProcessRole;
}

export function setActiveProcessRole(role: ManagementProcessRole): void {
  activeProcessRole = role;
}

export function resolveManagementProcessRole(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ManagementProcessRole {
  let rawRole: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg.startsWith("--role=")) {
      rawRole = arg.slice("--role=".length).trim().toLowerCase();
      break;
    }
    if (arg === "--role") {
      const next = args[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Flag --role requires a value of 'all', 'api', or 'worker'");
      }
      rawRole = next.trim().toLowerCase();
      break;
    }
  }

  if (rawRole === undefined) {
    const envRole = env.SUPACLOUD_PROCESS_ROLE?.trim().toLowerCase();
    if (envRole) rawRole = envRole;
  }

  if (rawRole === undefined || rawRole === "") return "all";
  if ((MANAGEMENT_PROCESS_ROLES as readonly string[]).includes(rawRole)) {
    return rawRole as ManagementProcessRole;
  }
  throw new Error(
    `Invalid SupaCloud process role '${rawRole}'. Expected one of: ${MANAGEMENT_PROCESS_ROLES.join(", ")}`,
  );
}

export function isServerStartupInvocation(args: readonly string[]): boolean {
  if (args.length === 0) return true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--server" || arg.startsWith("--role=")) continue;
    if (arg === "--role") {
      i += 1;
      continue;
    }
    return false;
  }
  return true;
}

export function getProcessRoleCapabilities(role: ManagementProcessRole): ProcessRoleCapabilities {
  return {
    role,
    runHttpServer: role !== "worker",
    runHeavyWorkers: role !== "api",
    runControlReconcilers: role !== "worker",
    runWorkerHealthServer: role === "worker",
  };
}

export interface WorkerHealthServerHandle {
  port: number;
  stop: () => void;
}

export function startWorkerHealthServer(options: {
  port?: number;
  role: ManagementProcessRole;
  isDraining: () => boolean;
  activeWorkers: () => string[];
}): WorkerHealthServerHandle | null {
  if (process.env.SUPACLOUD_WORKER_HEALTH_DISABLED === "true") {
    return null;
  }
  const envPort = Number.parseInt(process.env.SUPACLOUD_WORKER_HEALTH_PORT || "", 10);
  const port = options.port !== undefined
    ? options.port
    : Number.isFinite(envPort)
      ? envPort
      : 9099;

  if (port === 0 && options.port !== 0) return null;

  const server = Bun.serve({
    port,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/health") {
        return Response.json({
          status: "ok",
          role: options.role,
          workers: options.activeWorkers(),
        });
      }
      if (path === "/ready") {
        const draining = options.isDraining();
        return Response.json(
          {
            status: draining ? "draining" : "ready",
            role: options.role,
            workers: options.activeWorkers(),
          },
          { status: draining ? 503 : 200 },
        );
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    },
  });

  return {
    port: server.port ?? port,
    stop: () => server.stop(true),
  };
}

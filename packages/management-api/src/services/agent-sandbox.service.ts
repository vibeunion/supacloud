import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

export type SandboxIsolationBackend =
  | "gvisor"
  | "kata-microvm"
  | "podman-rootless"
  | "docker-hardened";

export type SandboxIsolationLevel =
  | "microvm-or-user-kernel"
  | "container-rootless"
  | "container-hardened";

export interface SandboxConfig {
  readonly enabled: boolean;
  readonly backend: SandboxIsolationBackend | null;
  readonly image: string;
  readonly workspacesRoot: string;
  readonly allowInstallEgress: boolean;
  readonly defaultCpuLimit: number;
  readonly defaultMemoryMb: number;
  readonly defaultPidsLimit: number;
  readonly defaultTimeoutMs: number;
}

export interface SandboxReadinessReport {
  readonly ready: boolean;
  readonly enabled: boolean;
  readonly backend: SandboxIsolationBackend | null;
  readonly isolationLevel: SandboxIsolationLevel | null;
  readonly image: string;
  readonly runtimeBinary: string | null;
  readonly runtimeAvailable: boolean;
  readonly allowInstallEgress: boolean;
  readonly hardenedFlags: string[];
  readonly reason?: string;
}

export interface SandboxExecRequest {
  readonly projectRef: string;
  readonly workspaceDir: string;
  readonly command: readonly string[];
  readonly allowEgress?: boolean;
  readonly cpuLimit?: number;
  readonly memoryMb?: number;
  readonly pidsLimit?: number;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string>>;
}

export interface SandboxCommandSpec {
  readonly binary: string;
  readonly args: string[];
  readonly env: Record<string, string>;
  readonly networkMode: "none" | "egress";
  readonly timeoutMs: number;
  readonly isolationBackend: SandboxIsolationBackend;
  readonly isolationLevel: SandboxIsolationLevel;
}

export interface SandboxExecReceipt {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly isolationBackend: SandboxIsolationBackend;
  readonly isolationLevel: SandboxIsolationLevel;
  readonly networkMode: "none" | "egress";
}

export type SandboxBinaryProbe = (binary: string, args: string[]) => Promise<boolean>;

export type SandboxProcessSpawn = (input: {
  binary: string;
  args: string[];
  env: Record<string, string>;
  timeoutMs: number;
}) => Promise<{ exitCode: number; timedOut: boolean; stdout: string; stderr: string }>;

const PROJECT_REF_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_PUBLIC_ENV_RE = /^(?:VITE_|NEXT_PUBLIC_|PUBLIC_|NUXT_PUBLIC_|ASTRO_PUBLIC_)?SUPABASE_(?:URL|ANON_KEY|PUBLISHABLE_KEY)$/;
const SENSITIVE_ENV_KEY_RE =
  /^(?:SUPACLOUD_|MANAGEMENT_API_|SUPABASE_SERVICE_ROLE_KEY$|SUPABASE_ACCESS_TOKEN$|DATABASE_URL$|DATABASE_URI$)|(?:^|_)(?:SECRET|PASSWORD|PASS|PRIVATE_KEY|ACCESS_KEY|API_KEY|KEY|TOKEN|CREDENTIAL)(?:_|$)/i;
const MAX_OUTPUT_BYTES = 256 * 1024;

const HARDENED_FLAGS = [
  "--read-only",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges:true",
  "--tmpfs=/tmp:rw,noexec,nosuid,size=256m",
];

function parseIsolationBackend(raw: string | undefined): SandboxIsolationBackend | null {
  const val = raw?.trim().toLowerCase();
  if (val === "gvisor" || val === "kata-microvm" || val === "podman-rootless" || val === "docker-hardened") {
    return val;
  }
  return null;
}

export function isolationLevelForBackend(backend: SandboxIsolationBackend): SandboxIsolationLevel {
  switch (backend) {
    case "gvisor":
    case "kata-microvm":
      return "microvm-or-user-kernel";
    case "podman-rootless":
      return "container-rootless";
    case "docker-hardened":
      return "container-hardened";
  }
}

function clampNumber(raw: number | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, raw));
}

export function loadSandboxConfig(env: NodeJS.ProcessEnv = process.env): SandboxConfig {
  const enabled = env["SUPACLOUD_AGENT_SANDBOX_ENABLED"] === "1";
  const backend = parseIsolationBackend(env["SUPACLOUD_AGENT_SANDBOX_BACKEND"]);
  const image = env["SUPACLOUD_AGENT_SANDBOX_IMAGE"]?.trim() || "oven/bun:1-alpine";
  const workspacesRoot = resolve(
    env["SUPACLOUD_AGENT_WORKSPACES_ROOT"]?.trim() || "/var/lib/supacloud/agent-workspaces",
  );
  const allowInstallEgress = env["SUPACLOUD_AGENT_SANDBOX_ALLOW_INSTALL_EGRESS"] === "1";

  return {
    enabled,
    backend,
    image,
    workspacesRoot,
    allowInstallEgress,
    defaultCpuLimit: 1,
    defaultMemoryMb: 1024,
    defaultPidsLimit: 128,
    defaultTimeoutMs: 60_000,
  };
}

async function defaultBinaryProbe(binary: string, args: string[]): Promise<boolean> {
  try {
    const child = Bun.spawn([binary, ...args], {
      stdout: "ignore",
      stderr: "ignore",
      stdin: "ignore",
    });
    const code = await child.exited;
    return code === 0;
  } catch {
    return false;
  }
}

export async function inspectSandboxReadiness(options: {
  env?: NodeJS.ProcessEnv;
  probeBinary?: SandboxBinaryProbe;
} = {}): Promise<SandboxReadinessReport> {
  const config = loadSandboxConfig(options.env);
  const probe = options.probeBinary ?? defaultBinaryProbe;
  const isolationLevel = config.backend ? isolationLevelForBackend(config.backend) : null;

  if (!config.enabled) {
    return {
      ready: false,
      enabled: false,
      backend: config.backend,
      isolationLevel,
      image: config.image,
      runtimeBinary: null,
      runtimeAvailable: false,
      allowInstallEgress: config.allowInstallEgress,
      hardenedFlags: [...HARDENED_FLAGS],
      reason: "Isolated agent sandbox is disabled. Set SUPACLOUD_AGENT_SANDBOX_ENABLED=1 and configure SUPACLOUD_AGENT_SANDBOX_BACKEND (gvisor|kata-microvm|podman-rootless|docker-hardened).",
    };
  }

  if (!config.backend) {
    return {
      ready: false,
      enabled: true,
      backend: null,
      isolationLevel: null,
      image: config.image,
      runtimeBinary: null,
      runtimeAvailable: false,
      allowInstallEgress: config.allowInstallEgress,
      hardenedFlags: [...HARDENED_FLAGS],
      reason: "Invalid or missing SUPACLOUD_AGENT_SANDBOX_BACKEND. Must be one of: gvisor, kata-microvm, podman-rootless, docker-hardened.",
    };
  }

  const runtimeBinary = config.backend === "podman-rootless" ? "podman" : "docker";
  const baseAvailable = await probe(runtimeBinary, ["--version"]);
  let runtimeAvailable = baseAvailable;
  let extraMissing: string | null = null;

  if (baseAvailable && config.backend === "gvisor") {
    const runscAvailable = await probe("runsc", ["--version"]);
    if (!runscAvailable) {
      runtimeAvailable = false;
      extraMissing = "gVisor runtime binary (runsc) not found on host";
    }
  } else if (baseAvailable && config.backend === "kata-microvm") {
    const kataAvailable = await probe("kata-runtime", ["--version"]);
    if (!kataAvailable) {
      runtimeAvailable = false;
      extraMissing = "Kata MicroVM runtime binary (kata-runtime) not found on host";
    }
  }

  return {
    ready: runtimeAvailable,
    enabled: true,
    backend: config.backend,
    isolationLevel,
    image: config.image,
    runtimeBinary,
    runtimeAvailable,
    allowInstallEgress: config.allowInstallEgress,
    hardenedFlags: [...HARDENED_FLAGS],
    ...(runtimeAvailable
      ? {}
      : {
          reason: extraMissing ?? `Container runtime binary '${runtimeBinary}' is not available on host`,
        }),
  };
}

function containsServiceRoleJwt(value: string): boolean {
  for (const match of value.matchAll(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g)) {
    const payload = match[0]?.split(".")[1];
    if (!payload) continue;
    try {
      const claims = JSON.parse(
        Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
      ) as { role?: unknown };
      if (claims.role === "service_role") return true;
    } catch {
      // ignore non-JWT strings
    }
  }
  return false;
}

export function sanitizeSandboxEnv(rawEnv?: Readonly<Record<string, string>>): Record<string, string> {
  if (!rawEnv) return {};
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (typeof value !== "string" || key.includes("\0") || value.includes("\0")) continue;
    if (containsServiceRoleJwt(value)) {
      throw new Error(`Refusing to inject service_role JWT into sandbox env (${key})`);
    }
    if (!SAFE_PUBLIC_ENV_RE.test(key) && SENSITIVE_ENV_KEY_RE.test(key)) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

function validateWorkspaceInsideRoot(workspacesRoot: string, workspaceDir: string): string {
  if (!workspaceDir || workspaceDir.includes("\0")) {
    throw new Error("Invalid sandbox workspaceDir");
  }
  const root = existsSync(workspacesRoot) ? realpathSync(workspacesRoot) : resolve(workspacesRoot);
  const candidate = resolve(root, workspaceDir);
  const rel = relative(root, candidate);
  if (!rel || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) {
    throw new Error(`Sandbox workspaceDir must stay inside workspacesRoot (${root})`);
  }
  if (existsSync(candidate)) {
    const info = lstatSync(candidate);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("Sandbox workspaceDir must be a real directory (not a symlink)");
    }
    const realTarget = realpathSync(candidate);
    const realRel = relative(root, realTarget);
    if (!realRel || realRel === ".." || realRel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(realRel)) {
      throw new Error("Sandbox workspaceDir resolved outside workspacesRoot");
    }
    return realTarget;
  }
  return candidate;
}

export async function buildSandboxCommandSpec(
  request: SandboxExecRequest,
  config: SandboxConfig,
): Promise<SandboxCommandSpec> {
  if (!config.enabled || !config.backend) {
    throw new Error("Agent sandbox is disabled or misconfigured; refusing unsandboxed execution");
  }
  if (!PROJECT_REF_RE.test(request.projectRef)) {
    throw new Error("Invalid projectRef for sandbox execution");
  }
  if (!Array.isArray(request.command) || request.command.length === 0 || request.command.length > 64) {
    throw new Error("Sandbox command must contain 1-64 arguments");
  }
  for (const arg of request.command) {
    if (typeof arg !== "string" || arg.length === 0 || arg.includes("\0")) {
      throw new Error("Invalid sandbox command argument");
    }
  }
  if (request.allowEgress === true && !config.allowInstallEgress) {
    throw new Error("Network egress is disabled in agent sandbox (SUPACLOUD_AGENT_SANDBOX_ALLOW_INSTALL_EGRESS != 1)");
  }

  const resolvedWorkspace = validateWorkspaceInsideRoot(config.workspacesRoot, request.workspaceDir);
  const root = existsSync(config.workspacesRoot) ? realpathSync(config.workspacesRoot) : resolve(config.workspacesRoot);
  const authorizedWorkspace = resolve(root, request.projectRef);
  if (relative(root, authorizedWorkspace) !== request.projectRef || resolvedWorkspace !== authorizedWorkspace) {
    throw new Error("Sandbox workspaceDir must be the authorized project workspace");
  }
  const cpuLimit = clampNumber(request.cpuLimit, config.defaultCpuLimit, 0.25, 4);
  const memoryMb = Math.trunc(clampNumber(request.memoryMb, config.defaultMemoryMb, 128, 4096));
  const pidsLimit = Math.trunc(clampNumber(request.pidsLimit, config.defaultPidsLimit, 32, 512));
  const timeoutMs = Math.trunc(clampNumber(request.timeoutMs, config.defaultTimeoutMs, 1_000, 180_000));
  const networkMode: "none" | "egress" = request.allowEgress === true ? "egress" : "none";
  const env = sanitizeSandboxEnv(request.env);
  const isolationBackend = config.backend;
  const isolationLevel = isolationLevelForBackend(isolationBackend);

  const binary = isolationBackend === "podman-rootless" ? "podman" : "docker";
  const args: string[] = ["run", "--rm"];

  if (isolationBackend === "gvisor") {
    args.push("--runtime=runsc");
  } else if (isolationBackend === "kata-microvm") {
    args.push("--runtime=kata-runtime");
  } else if (isolationBackend === "podman-rootless") {
    args.push("--userns=keep-id");
  }

  args.push(
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=256m",
    "--cap-drop=ALL",
    "--security-opt",
    "no-new-privileges:true",
    "--pids-limit",
    String(pidsLimit),
    "--memory",
    `${memoryMb}m`,
    "--memory-swap",
    `${memoryMb}m`,
    "--cpus",
    String(cpuLimit),
    "--network",
    networkMode === "none" ? "none" : "bridge",
    "--workdir",
    "/workspace",
    "-v",
    `${resolvedWorkspace}:/workspace:rw`,
  );

  for (const [key, value] of Object.entries(env)) {
    args.push("-e", `${key}=${value}`);
  }

  args.push(config.image, ...request.command);

  return {
    binary,
    args,
    env,
    networkMode,
    timeoutMs,
    isolationBackend,
    isolationLevel,
  };
}

async function defaultSpawnSandboxProcess(input: {
  binary: string;
  args: string[];
  env: Record<string, string>;
  timeoutMs: number;
}): Promise<{ exitCode: number; timedOut: boolean; stdout: string; stderr: string }> {
  const child = Bun.spawn([input.binary, ...input.args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin", NO_COLOR: "1" },
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, input.timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout ? new Response(child.stdout).text() : Promise.resolve(""),
      child.stderr ? new Response(child.stderr).text() : Promise.resolve(""),
      child.exited,
    ]);
    return { exitCode: exitCode ?? 1, timedOut, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

function capOutput(text: string): { value: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= MAX_OUTPUT_BYTES) {
    return { value: text, truncated: false };
  }
  const buf = Buffer.from(text, "utf8").subarray(0, MAX_OUTPUT_BYTES);
  return { value: buf.toString("utf8"), truncated: true };
}

export async function executeInSandbox(
  request: SandboxExecRequest,
  options: {
    env?: NodeJS.ProcessEnv;
    probeBinary?: SandboxBinaryProbe;
    spawnFn?: SandboxProcessSpawn;
  } = {},
): Promise<SandboxExecReceipt> {
  const config = loadSandboxConfig(options.env);
  const readiness = await inspectSandboxReadiness({
    env: options.env,
    probeBinary: options.probeBinary,
  });
  if (!readiness.ready) {
    throw new Error(readiness.reason ?? "Agent sandbox runtime is not ready");
  }

  const spec = await buildSandboxCommandSpec(request, config);
  const spawnFn = options.spawnFn ?? defaultSpawnSandboxProcess;
  const t0 = performance.now();
  const result = await spawnFn({
    binary: spec.binary,
    args: spec.args,
    env: spec.env,
    timeoutMs: spec.timeoutMs,
  });
  const durationMs = Math.max(1, Math.round(performance.now() - t0));

  const out = capOutput(result.stdout);
  const err = capOutput(result.stderr);

  return {
    ok: !result.timedOut && result.exitCode === 0,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs,
    stdout: out.value,
    stderr: err.value,
    truncated: out.truncated || err.truncated,
    isolationBackend: spec.isolationBackend,
    isolationLevel: spec.isolationLevel,
    networkMode: spec.networkMode,
  };
}

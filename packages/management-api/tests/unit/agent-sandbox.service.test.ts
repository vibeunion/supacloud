import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSandboxCommandSpec,
  executeInSandbox,
  inspectSandboxReadiness,
  loadSandboxConfig,
  sanitizeSandboxEnv,
} from "../../src/services/agent-sandbox.service";

const dirs: string[] = [];

afterEach(async () => {
  for (const d of dirs.splice(0)) {
    await rm(d, { recursive: true, force: true });
  }
});

describe("agent-sandbox.service", () => {
  test("fails closed when sandbox is disabled or host runtime binary is unavailable", async () => {
    const disabled = await inspectSandboxReadiness({ env: {} });
    expect(disabled.ready).toBe(false);
    expect(disabled.enabled).toBe(false);
    expect(disabled.reason).toContain("disabled");

    const missingRuntime = await inspectSandboxReadiness({
      env: {
        SUPACLOUD_AGENT_SANDBOX_ENABLED: "1",
        SUPACLOUD_AGENT_SANDBOX_BACKEND: "gvisor",
      },
      probeBinary: async (bin) => bin === "docker", // docker exists, runsc missing
    });
    expect(missingRuntime.ready).toBe(false);
    expect(missingRuntime.reason).toContain("runsc");

    await expect(
      executeInSandbox(
        { projectRef: "proj_1", workspaceDir: "proj_1", command: ["bun", "test"] },
        { env: {} },
      ),
    ).rejects.toThrow(/disabled/);
  });

  test("builds hardened command specs for gvisor, kata-microvm, and podman-rootless", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-sandbox-root-"));
    dirs.push(root);
    const ws = join(root, "proj_alpha");
    await mkdir(ws, { recursive: true });

    const gvisorCfg = loadSandboxConfig({
      SUPACLOUD_AGENT_SANDBOX_ENABLED: "1",
      SUPACLOUD_AGENT_SANDBOX_BACKEND: "gvisor",
      SUPACLOUD_AGENT_WORKSPACES_ROOT: root,
    });
    const gvisorSpec = await buildSandboxCommandSpec(
      {
        projectRef: "proj_alpha",
        workspaceDir: "proj_alpha",
        command: ["bun", "run", "build"],
        env: { VITE_SUPABASE_URL: "http://127.0.0.1:54321" },
      },
      gvisorCfg,
    );
    expect(gvisorSpec.binary).toBe("docker");
    expect(gvisorSpec.args).toContain("--runtime=runsc");
    expect(gvisorSpec.args).toContain("--read-only");
    expect(gvisorSpec.args).toContain("--cap-drop=ALL");
    expect(gvisorSpec.args).toContain("none");
    expect(gvisorSpec.isolationLevel).toBe("microvm-or-user-kernel");

    const kataCfg = loadSandboxConfig({
      SUPACLOUD_AGENT_SANDBOX_ENABLED: "1",
      SUPACLOUD_AGENT_SANDBOX_BACKEND: "kata-microvm",
      SUPACLOUD_AGENT_WORKSPACES_ROOT: root,
    });
    const kataSpec = await buildSandboxCommandSpec(
      { projectRef: "proj_alpha", workspaceDir: "proj_alpha", command: ["bun", "test"] },
      kataCfg,
    );
    expect(kataSpec.args).toContain("--runtime=kata-runtime");
    expect(kataSpec.isolationLevel).toBe("microvm-or-user-kernel");

    const podmanCfg = loadSandboxConfig({
      SUPACLOUD_AGENT_SANDBOX_ENABLED: "1",
      SUPACLOUD_AGENT_SANDBOX_BACKEND: "podman-rootless",
      SUPACLOUD_AGENT_WORKSPACES_ROOT: root,
    });
    const podmanSpec = await buildSandboxCommandSpec(
      { projectRef: "proj_alpha", workspaceDir: "proj_alpha", command: ["bun", "test"] },
      podmanCfg,
    );
    expect(podmanSpec.binary).toBe("podman");
    expect(podmanSpec.args).toContain("--userns=keep-id");
    expect(podmanSpec.isolationLevel).toBe("container-rootless");
  });

  test("blocks workspace traversal, unauthorized egress, and secret/service_role env leaks", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-sandbox-sec-"));
    dirs.push(root);
    await mkdir(join(root, "proj_1"), { recursive: true });

    const cfg = loadSandboxConfig({
      SUPACLOUD_AGENT_SANDBOX_ENABLED: "1",
      SUPACLOUD_AGENT_SANDBOX_BACKEND: "gvisor",
      SUPACLOUD_AGENT_WORKSPACES_ROOT: root,
    });

    await expect(
      buildSandboxCommandSpec(
        { projectRef: "proj_1", workspaceDir: "../../etc", command: ["ls"] },
        cfg,
      ),
    ).rejects.toThrow(/inside workspacesRoot/);

    await mkdir(join(root, "proj_2"), { recursive: true });
    await expect(
      buildSandboxCommandSpec(
        { projectRef: "proj_1", workspaceDir: "proj_2", command: ["ls"] },
        cfg,
      ),
    ).rejects.toThrow(/authorized project workspace/);

    await expect(
      buildSandboxCommandSpec(
        { projectRef: "proj_1", workspaceDir: "proj_1", command: ["bun", "install"], allowEgress: true },
        cfg,
      ),
    ).rejects.toThrow(/egress/i);

    const sanitized = sanitizeSandboxEnv({
      VITE_SUPABASE_URL: "https://api.example.com",
      VITE_SUPABASE_ANON_KEY: "anon-key",
      SUPABASE_SERVICE_ROLE_KEY: "should-strip",
      SUPACLOUD_API_TOKEN: "should-strip",
      DATABASE_URL: "postgres://should-strip",
      OPENAI_API_KEY: "should-strip",
    });
    expect(sanitized).toEqual({
      VITE_SUPABASE_URL: "https://api.example.com",
      VITE_SUPABASE_ANON_KEY: "anon-key",
    });

    const serviceJwt = [
      Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url"),
      Buffer.from('{"role":"service_role"}').toString("base64url"),
      "signature_part_here",
    ].join(".");
    expect(() => sanitizeSandboxEnv({ PUBLIC_KEY: serviceJwt })).toThrow(/service_role/);
  });

  test("executeInSandbox runs command through injected isolated runtime and captures receipt", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-sandbox-exec-"));
    dirs.push(root);
    await mkdir(join(root, "proj_ok"), { recursive: true });

    const calls: Array<{ binary: string; args: string[] }> = [];
    const receipt = await executeInSandbox(
      { projectRef: "proj_ok", workspaceDir: "proj_ok", command: ["bun", "run", "build"] },
      {
        env: {
          SUPACLOUD_AGENT_SANDBOX_ENABLED: "1",
          SUPACLOUD_AGENT_SANDBOX_BACKEND: "gvisor",
          SUPACLOUD_AGENT_WORKSPACES_ROOT: root,
        },
        probeBinary: async () => true,
        spawnFn: async (input) => {
          calls.push({ binary: input.binary, args: input.args });
          return { exitCode: 0, timedOut: false, stdout: "built dist/index.js\n", stderr: "" };
        },
      },
    );

    expect(receipt.ok).toBe(true);
    expect(receipt.exitCode).toBe(0);
    expect(receipt.isolationBackend).toBe("gvisor");
    expect(receipt.networkMode).toBe("none");
    expect(receipt.stdout).toContain("built dist/index.js");
    expect(calls[0]?.binary).toBe("docker");
    expect(calls[0]?.args).toContain("--runtime=runsc");
  });
});

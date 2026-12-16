import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readdir, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeInstallInputAtomic, type InstallInputValues } from "./install";
import { probeLiveHostCompatibility } from "./services/offline-package-center.service";

export interface BootstrapWizardSizingPreset {
  tier: "starter" | "department" | "enterprise";
  labelZh: string;
  labelEn: string;
  recommendedMinRamGb: number;
  postgresSharedBuffersMb: number;
  postgresMaxConnections: number;
  victoriaLogsRetention: string;
}

export interface BootstrapWizardState {
  hostIp: string;
  totalMemoryGb: number;
  freeDiskGb: number;
  detectedAddons: string[];
  recommendedTier: BootstrapWizardSizingPreset["tier"];
  presets: BootstrapWizardSizingPreset[];
}

export interface BootstrapUiServerOptions {
  host?: string;
  port?: number;
  bundleRoot?: string;
  configOutputPath?: string;
  token?: string;
  onExecuteInstall?: (plan: InstallInputValues, selectedAddons: string[]) => Promise<void>;
}

export interface RunningBootstrapUiServer {
  url: string;
  token: string;
  port: number;
  sshTunnelHint: string;
  stop: () => void;
}

function detectPrimaryIpv4(): string {
  const nets = os.networkInterfaces();
  for (const key of Object.keys(nets)) {
    for (const entry of nets[key] ?? []) {
      if (entry.family === "IPv4" && !entry.internal) {
        return entry.address;
      }
    }
  }
  return "127.0.0.1";
}

export function computeBootstrapSizingPresets(totalMemoryBytes: number): {
  totalMemoryGb: number;
  recommendedTier: BootstrapWizardSizingPreset["tier"];
  presets: BootstrapWizardSizingPreset[];
} {
  const totalMemoryGb = Math.max(1, Math.round(totalMemoryBytes / 1024 / 1024 / 1024));
  const recommendedTier: BootstrapWizardSizingPreset["tier"] =
    totalMemoryGb >= 32 ? "enterprise" : totalMemoryGb >= 16 ? "department" : "starter";
  const presets: BootstrapWizardSizingPreset[] = [
    {
      tier: "starter",
      labelZh: "轻量体验 / POC (4–8 GB)",
      labelEn: "POC / Starter (4–8 GB)",
      recommendedMinRamGb: 4,
      postgresSharedBuffersMb: 1024,
      postgresMaxConnections: 120,
      victoriaLogsRetention: "7d",
    },
    {
      tier: "department",
      labelZh: "部门级生产 (16 GB)",
      labelEn: "Department Production (16 GB)",
      recommendedMinRamGb: 16,
      postgresSharedBuffersMb: 4096,
      postgresMaxConnections: 300,
      victoriaLogsRetention: "14d",
    },
    {
      tier: "enterprise",
      labelZh: "高并发产线 / 企业级 (32 GB+)",
      labelEn: "Enterprise High-Concurrency (32 GB+)",
      recommendedMinRamGb: 32,
      postgresSharedBuffersMb: Math.min(16384, Math.max(8192, Math.floor((totalMemoryGb * 1024) / 4))),
      postgresMaxConnections: 600,
      victoriaLogsRetention: "30d",
    },
  ];
  return { totalMemoryGb, recommendedTier, presets };
}

function verifyBearerOrQueryToken(request: Request, expectedToken: string): boolean {
  const url = new URL(request.url);
  const authHeader = request.headers.get("authorization") ?? "";
  const candidate = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : (url.searchParams.get("token") ?? "").trim();
  if (!candidate) return false;
  const left = Buffer.from(candidate, "utf8");
  const right = Buffer.from(expectedToken, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function generateRandomSecret(length = 28): string {
  return randomBytes(length).toString("base64url").slice(0, length);
}

export function renderInstallYamlSummary(
  values: InstallInputValues,
  selectedAddons: readonly string[],
  tier: string,
): string {
  const lines = [
    "# SupaCloud Reproducible Offline Installation Plan",
    "schema: supacloud.offline-install-plan.v1",
    `profile: ${JSON.stringify(values.SUPACLOUD_DEPLOYMENT_PROFILE ?? "podman")}`,
    `sizing_tier: ${JSON.stringify(tier)}`,
    "network:",
    `  internal_ip: ${JSON.stringify(values.INTERNAL_IP ?? "127.0.0.1")}`,
    `  api_domain: ${JSON.stringify(values.SUPABASE_PUBLIC_DOMAIN ?? "")}`,
    `  studio_domain: ${JSON.stringify(values.SUPABASE_STUDIO_DOMAIN ?? "")}`,
    "storage:",
    `  type: ${JSON.stringify(values.S3_STORAGE_TYPE ?? "juicefs")}`,
    "observability:",
    `  logs_enabled: ${values.SUPACLOUD_LOGS_ENABLED !== "false"}`,
    `  retention: ${JSON.stringify(values.VICTORIALOGS_RETENTION ?? "14d")}`,
    "addons:",
    ...(selectedAddons.length > 0
      ? selectedAddons.map((addon) => `  - ${JSON.stringify(addon)}`)
      : ["  # none selected"]),
    "",
  ];
  return lines.join("\n");
}

function renderBootstrapHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>SupaCloud 离线安装向导 · Air-Gap Bootstrap Setup</title>
<style>
  :root { color-scheme: light dark; --bg: #0f1115; --card: #171a21; --border: #2a2f3a; --text: #f3f4f6; --muted: #9ca3af; --brand: #10b981; --danger: #ef4444; --warn: #f59e0b; }
  @media (prefers-color-scheme: light) { :root { --bg: #f8fafc; --card: #ffffff; --border: #e2e8f0; --text: #0f172a; --muted: #64748b; --brand: #059669; } }
  * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { margin: 0; background: var(--bg); color: var(--text); padding: 28px 16px; }
  .wrap { max-width: 880px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px; }
  h1 { margin: 0 0 6px; font-size: 20px; }
  h2 { margin: 0 0 12px; font-size: 15px; }
  p { margin: 0; color: var(--muted); font-size: 13px; line-height: 1.5; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px; margin-top: 12px; }
  .pill { border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-size: 12px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 99px; font-size: 11px; font-weight: 600; }
  .ok { background: rgba(16,185,129,.15); color: var(--brand); }
  .err { background: rgba(239,68,68,.15); color: var(--danger); }
  .warn { background: rgba(245,158,11,.15); color: var(--warn); }
  label { display: block; font-size: 12px; font-weight: 600; margin: 10px 0 4px; }
  input, select { width: 100%; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: transparent; color: var(--text); font-size: 13px; }
  button { cursor: pointer; border: 0; border-radius: 8px; padding: 10px 16px; font-size: 13px; font-weight: 600; background: var(--brand); color: #fff; }
  button:disabled { opacity: .45; cursor: not-allowed; }
  pre { background: rgba(0,0,0,.25); padding: 12px; border-radius: 8px; font-size: 12px; overflow-x: auto; max-height: 220px; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <div>
          <h1>SupaCloud 内网离线安装向导</h1>
          <p>零外网依赖 · Linux 及 openEuler / Anolis / OpenCloudOS 兼容预检 · 安装完成自动销毁临时端口</p>
        </div>
        <span id="status-badge" class="badge warn">正在体检...</span>
      </div>
    </div>

    <div class="card">
      <h2>1. 宿主机环境与信创兼容红绿灯</h2>
      <div id="preflight-grid" class="grid"></div>
      <div id="preflight-notes" style="margin-top:10px;font-size:12px;color:var(--muted)"></div>
    </div>

    <div class="card">
      <h2>2. 资源规格档位、网络域名与 Add-ons 可选组件</h2>
      <div class="grid">
        <div>
          <label>规格预设档位</label>
          <select id="tier"></select>
        </div>
        <div>
          <label>服务器内网 IP</label>
          <input id="ip" placeholder="192.168.1.10" />
        </div>
        <div>
          <label>API 网关域名</label>
          <input id="apiDomain" placeholder="api.supacloud.internal" />
        </div>
        <div>
          <label>控制台 (Studio) 域名</label>
          <input id="studioDomain" placeholder="studio.supacloud.internal" />
        </div>
      </div>
      <label style="margin-top:14px">已识别的 addons/ 离线扩展包</label>
      <div id="addons-list" class="grid"></div>
    </div>

    <div class="card">
      <h2>3. 导出应急凭据卡与执行离线部署</h2>
      <p>必须先生成并保存应急凭据与可复刻的 supacloud.install.yaml，随后解锁一键离线安装。</p>
      <div style="display:flex;gap:10px;margin-top:12px">
        <button id="btn-plan" type="button">生成凭据与 install.yaml</button>
        <button id="btn-exec" type="button" disabled>开始离线安装并完成后自动关闭向导</button>
      </div>
      <pre id="output-box" style="display:none;margin-top:12px"></pre>
    </div>
  </div>
<script>
  const token = new URLSearchParams(location.search).get("token") || "";
  const headers = { "Authorization": "Bearer " + token, "Content-Type": "application/json" };
  let exported = false;

  async function init() {
    const res = await fetch("/api/preflight", { headers });
    const data = await res.json();
    const compat = data.compatibility;
    const badge = document.getElementById("status-badge");
    badge.textContent = compat.supported ? "预检通过" : "存在阻断项";
    badge.className = "badge " + (compat.supported ? "ok" : "err");

    document.getElementById("ip").value = data.state.hostIp;
    document.getElementById("apiDomain").value = "api." + data.state.hostIp + ".nip.io";
    document.getElementById("studioDomain").value = "studio." + data.state.hostIp + ".nip.io";

    const items = [
      ["操作系统", compat.prettyName + " (" + compat.distroFamily + ")"],
      ["架构与内存页", compat.architecture + " / " + (compat.pageSizeBytes / 1024) + "KB Page"],
      ["容器运行时", compat.containerRuntime + " (systemd .service)"],
      ["SELinux / 宿主机隔离", compat.selinuxMode + " / 零源污染"],
      ["可用内存 / 磁盘", data.state.totalMemoryGb + " GB / " + data.state.freeDiskGb + " GB"]
    ];
    document.getElementById("preflight-grid").innerHTML = items.map(([k, v]) =>
      '<div class="pill"><div style="color:var(--muted);margin-bottom:4px">' + k + '</div><b>' + v + '</b></div>'
    ).join("");

    const notes = [...compat.blockers.map(b => "❌ " + b), ...compat.warnings.map(w => "ℹ️ " + w)];
    document.getElementById("preflight-notes").innerHTML = notes.join("<br/>");

    const tierSel = document.getElementById("tier");
    tierSel.innerHTML = data.state.presets.map(p =>
      '<option value="' + p.tier + '"' + (p.tier === data.state.recommendedTier ? " selected" : "") + '>' +
      p.labelZh + " — PG shared_buffers=" + p.postgresSharedBuffersMb + "MB</option>"
    ).join("");

    const addonsEl = document.getElementById("addons-list");
    if (data.state.detectedAddons.length === 0) {
      addonsEl.innerHTML = '<div class="pill">addons/ 目录暂未放入可选扩展包（可安装后在控制台热装）</div>';
    } else {
      addonsEl.innerHTML = data.state.detectedAddons.map(a =>
        '<label class="pill" style="display:flex;align-items:center;gap:8px;margin:0"><input type="checkbox" class="addon-cb" value="' + a + '" checked style="width:auto"/>' + a + '</label>'
      ).join("");
    }
  }

  document.getElementById("btn-plan").onclick = async () => {
    const selectedAddons = Array.from(document.querySelectorAll(".addon-cb:checked")).map(el => el.value);
    const body = {
      tier: document.getElementById("tier").value,
      internalIp: document.getElementById("ip").value,
      apiDomain: document.getElementById("apiDomain").value,
      studioDomain: document.getElementById("studioDomain").value,
      selectedAddons
    };
    const res = await fetch("/api/export-plan", { method: "POST", headers, body: JSON.stringify(body) });
    const data = await res.json();
    const box = document.getElementById("output-box");
    box.style.display = "block";
    box.textContent = "=== 应急凭据（请立即离线保存）===\\n" + data.credentialsSummary + "\\n\\n" + data.installYaml;
    exported = true;
    document.getElementById("btn-exec").disabled = false;
  };

  document.getElementById("btn-exec").onclick = async () => {
    if (!exported) return;
    document.getElementById("btn-exec").disabled = true;
    const box = document.getElementById("output-box");
    const res = await fetch("/api/execute", { method: "POST", headers });
    const data = await res.json();
    box.textContent += "\\n\\n[部署完成] " + data.message + " — 临时安装向导端口即将自动销毁。";
    setTimeout(() => fetch("/api/teardown", { method: "POST", headers }).catch(() => {}), 800);
  };

  init();
</script>
</body>
</html>`;
}

export interface BootstrapSetupUiHandler {
  token: string;
  fetch: (request: Request) => Promise<Response>;
}

export function createBootstrapSetupUiHandler(
  options: BootstrapUiServerOptions & { onTeardown?: () => void } = {},
): BootstrapSetupUiHandler {
  const token = options.token ?? randomBytes(24).toString("hex");
  const bundleRoot = path.resolve(options.bundleRoot ?? process.cwd());
  const configOutputPath = path.resolve(
    options.configOutputPath ?? process.env.SUPACLOUD_INSTALL_CONFIG_FILE ?? "/etc/supabase/install.env",
  );

  let latestPlan: InstallInputValues | null = null;
  let latestAddons: string[] = [];

  return {
    token,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === "/healthz") {
        return Response.json({ status: "ok", mode: "bootstrap-ui" });
      }
      if (!verifyBearerOrQueryToken(request, token)) {
        return Response.json({ error: "Unauthorized: valid one-time bootstrap token required" }, { status: 401 });
      }

      if (request.method === "GET" && url.pathname === "/") {
        return new Response(renderBootstrapHtml(), {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        });
      }

      if (request.method === "GET" && url.pathname === "/api/preflight") {
        const compatibility = await probeLiveHostCompatibility(undefined, bundleRoot);
        const addonsDir = path.join(bundleRoot, "addons");
        const entries = await readdir(addonsDir).catch(() => []);
        const detectedAddons = entries.filter((name) => name.endsWith(".tar.zst") || name.endsWith(".tar.gz"));
        const fsInfo = await statfs(bundleRoot).catch(() => null);
        const freeDiskGb = fsInfo
          ? Number(((Number(fsInfo.bavail) * Number(fsInfo.bsize)) / 1024 / 1024 / 1024).toFixed(1))
          : 0;
        const sizing = computeBootstrapSizingPresets(os.totalmem());
        const state: BootstrapWizardState = {
          hostIp: detectPrimaryIpv4(),
          totalMemoryGb: sizing.totalMemoryGb,
          freeDiskGb,
          detectedAddons,
          recommendedTier: sizing.recommendedTier,
          presets: sizing.presets,
        };
        return Response.json({ compatibility, state });
      }

      if (request.method === "POST" && url.pathname === "/api/export-plan") {
        const body = (await request.json()) as {
          tier?: string;
          internalIp?: string;
          apiDomain?: string;
          studioDomain?: string;
          selectedAddons?: string[];
        };
        const sizing = computeBootstrapSizingPresets(os.totalmem());
        const preset = sizing.presets.find((p) => p.tier === body.tier) ?? sizing.presets[0]!;
        const internalIp = (body.internalIp ?? detectPrimaryIpv4()).trim();
        const apiDomain = (body.apiDomain ?? `api.${internalIp}.nip.io`).trim();
        const studioDomain = (body.studioDomain ?? `studio.${internalIp}.nip.io`).trim();
        const dashboardPassword = generateRandomSecret(20);
        const postgresPassword = generateRandomSecret(24);
        const jwtSecret = generateRandomSecret(40);

        const plan: InstallInputValues = {
          SUPACLOUD_DEPLOYMENT_PROFILE: "podman",
          INTERNAL_IP: internalIp,
          SUPABASE_PUBLIC_DOMAIN: apiDomain,
          SUPABASE_STUDIO_DOMAIN: studioDomain,
          DASHBOARD_USERNAME: "admin",
          DASHBOARD_PASSWORD: dashboardPassword,
          POSTGRES_PASSWORD: postgresPassword,
          GRAFANA_PASSWORD: dashboardPassword,
          JWT_SECRET: jwtSecret,
          S3_STORAGE_TYPE: "juicefs",
          SUPACLOUD_LOGS_ENABLED: "true",
          VICTORIALOGS_RETENTION: preset.victoriaLogsRetention,
        };
        latestPlan = plan;
        latestAddons = Array.isArray(body.selectedAddons)
          ? body.selectedAddons.filter((item): item is string => typeof item === "string")
          : [];

        await mkdir(path.dirname(configOutputPath), { recursive: true, mode: 0o700 });
        writeInstallInputAtomic(configOutputPath, plan);
        const installYaml = renderInstallYamlSummary(plan, latestAddons, preset.tier);
        const credentialsSummary = [
          `Studio URL: https://${studioDomain}`,
          `API Gateway: https://${apiDomain}`,
          `Dashboard Admin User: admin`,
          `Dashboard Password: ${dashboardPassword}`,
          `PostgreSQL Superuser Password: ${postgresPassword}`,
        ].join("\n");

        return Response.json({
          persistedConfigPath: configOutputPath,
          installYaml,
          credentialsSummary,
        });
      }

      if (request.method === "POST" && url.pathname === "/api/execute") {
        if (!latestPlan) {
          return Response.json(
            { error: "Export and save emergency credentials before executing offline installation" },
            { status: 409 },
          );
        }
        if (options.onExecuteInstall) {
          await options.onExecuteInstall(latestPlan, latestAddons);
        }
        return Response.json({
          status: "completed",
          message: "Offline installation configuration activated; bootstrap setup port scheduled for auto-teardown",
        });
      }

      if (request.method === "POST" && url.pathname === "/api/teardown") {
        setTimeout(() => {
          options.onTeardown?.();
        }, 25);
        return Response.json({ status: "tearing_down" });
      }

      return Response.json({ error: "Not found" }, { status: 404 });
    },
  };
}

export async function startBootstrapSetupUiServer(
  options: BootstrapUiServerOptions = {},
): Promise<RunningBootstrapUiServer> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 9443;
  let serverRef: Bun.Server<unknown> | null = null;
  const handler = createBootstrapSetupUiHandler({
    ...options,
    onTeardown: () => {
      serverRef?.stop(true);
    },
  });

  const server = Bun.serve({
    hostname: host,
    port: requestedPort,
    fetch: (request: Request) => handler.fetch(request),
  });
  serverRef = server;

  const actualPort = server.port ?? requestedPort;
  const hostIp = detectPrimaryIpv4();
  const displayHost = host === "0.0.0.0" ? hostIp : host;
  return {
    url: `http://${displayHost}:${actualPort}/?token=${handler.token}`,
    token: handler.token,
    port: actualPort,
    sshTunnelHint: `ssh -L ${actualPort}:127.0.0.1:${actualPort} root@${hostIp}`,
    stop: () => server.stop(true),
  };
}

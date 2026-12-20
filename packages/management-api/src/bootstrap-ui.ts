import { SQL } from "bun";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readdir, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  evaluateExternalPostgresPreflight,
  normalizeExternalPostgresConnection,
  type ExternalPostgresConnectionInput,
  type ExternalPostgresPreflightProbeInput,
  type ExternalPostgresPreflightReport,
  type NormalizedExternalPostgresConfig,
  type OfflineDatabaseMode,
} from "@supacloud/delivery/offline-bundle";
import { writeInstallInputAtomic, type InstallInputValues } from "./services/rust-platformd";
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
  defaultDatabaseMode: OfflineDatabaseMode;
  presets: BootstrapWizardSizingPreset[];
}

export interface BootstrapUiServerOptions {
  host?: string;
  port?: number;
  bundleRoot?: string;
  configOutputPath?: string;
  token?: string;
  probeExternalDatabase?: (databaseUrl: string) => Promise<ExternalPostgresPreflightProbeInput>;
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

export async function probeLiveExternalPostgres(
  databaseUrl: string,
): Promise<ExternalPostgresPreflightProbeInput> {
  const probeSql = new SQL({
    url: databaseUrl,
    max: 1,
    idleTimeout: 5,
    connectTimeout: 5,
  });
  try {
    const versionRows = (await probeSql`
      SELECT
        current_setting('server_version_num')::int AS version_num,
        current_setting('server_version') AS version_text
    `) as Array<{ version_num: number; version_text: string }>;
    const roleRows = (await probeSql`
      SELECT rolsuper, rolcreatedb, rolcreaterole
      FROM pg_roles
      WHERE rolname = current_user
      LIMIT 1
    `) as Array<{ rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean }>;
    const extRows = (await probeSql`
      SELECT name
      FROM pg_available_extensions
      WHERE name IN ('pgcrypto', 'uuid-ossp', 'vector', 'pg_stat_statements', 'pgmq', 'pg_graphql')
    `) as Array<{ name: string }>;

    const ver = versionRows[0];
    const role = roleRows[0];
    return {
      reachable: true,
      ...(typeof ver?.version_num === "number" ? { serverVersionNum: ver.version_num } : {}),
      ...(typeof ver?.version_text === "string" ? { serverVersionText: ver.version_text } : {}),
      isSuperuser: Boolean(role?.rolsuper),
      canCreateDb: Boolean(role?.rolcreatedb),
      canCreateRole: Boolean(role?.rolcreaterole),
      availableExtensions: extRows.map((row) => row.name),
    };
  } catch (error) {
    return {
      reachable: false,
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await probeSql.close({ timeout: 1 }).catch(() => {});
  }
}

export function renderInstallYamlSummary(
  values: InstallInputValues,
  selectedAddons: readonly string[],
  tier: string,
  externalDb?: NormalizedExternalPostgresConfig | null,
): string {
  const isExternal = values.SUPACLOUD_DEPLOYMENT_PROFILE === "external" && externalDb != null;
  const databaseSection = isExternal
    ? [
        "database:",
        '  mode: "external"',
        '  local_service: "disabled"',
        `  host: ${JSON.stringify(externalDb.host)}`,
        `  port: ${externalDb.port}`,
        `  database: ${JSON.stringify(externalDb.database)}`,
        `  username: ${JSON.stringify(externalDb.username)}`,
        `  sslmode: ${JSON.stringify(externalDb.sslMode)}`,
        `  database_url_redacted: ${JSON.stringify(externalDb.redactedDatabaseUrl)}`,
      ]
    : [
        "database:",
        '  mode: "bundled"',
        '  local_service: "supacloud-postgres.service"',
      ];

  const lines = [
    "# SupaCloud Reproducible Offline Installation Plan",
    "schema: supacloud.offline-install-plan.v1",
    `profile: ${JSON.stringify(values.SUPACLOUD_DEPLOYMENT_PROFILE ?? "podman")}`,
    `sizing_tier: ${JSON.stringify(tier)}`,
    ...databaseSection,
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
  .wrap { max-width: 900px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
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
  button.secondary { background: transparent; border: 1px solid var(--border); color: var(--text); }
  button:disabled { opacity: .45; cursor: not-allowed; }
  pre { background: rgba(0,0,0,.25); padding: 12px; border-radius: 8px; font-size: 12px; overflow-x: auto; max-height: 240px; }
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
      <h2>2. 数据库模式、资源规格、网络域名与 Add-ons 可选组件</h2>
      <div>
        <label>PostgreSQL 数据库部署模式</label>
        <select id="dbMode">
          <option value="bundled" selected>默认内置安装 PostgreSQL 19（开箱即用，自动托管本地服务）</option>
          <option value="external">对接已有 PostgreSQL 数据库（内网已有 PG 15–19 / RDS / 外部集群）</option>
        </select>
      </div>

      <div id="external-db-panel" class="pill" style="display:none;margin-top:12px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
          <b>对接已有 PostgreSQL 连接参数（将跳过本地 supacloud-postgres.service 启动）</b>
          <button id="btn-test-db" type="button" class="secondary" style="padding:6px 12px;font-size:12px">测试连接与扩展预检</button>
        </div>
        <div class="grid">
          <div>
            <label>数据库主机 (Host / IP)</label>
            <input id="dbHost" placeholder="127.0.0.1" />
          </div>
          <div>
            <label>端口 (Port)</label>
            <input id="dbPort" value="5432" />
          </div>
          <div>
            <label>控制面数据库名 (Database)</label>
            <input id="dbName" value="postgres" />
          </div>
          <div>
            <label>用户名 (Username)</label>
            <input id="dbUser" value="postgres" />
          </div>
          <div>
            <label>密码 (Password)</label>
            <input id="dbPassword" type="password" placeholder="数据库密码（仅写入 0600 install.env）" />
          </div>
          <div>
            <label>TLS / SSL 模式 (sslmode)</label>
            <select id="dbSslMode">
              <option value="prefer" selected>prefer（优先加密，兼容内网）</option>
              <option value="require">require（强制 TLS）</option>
              <option value="disable">disable（纯内网明文）</option>
              <option value="verify-ca">verify-ca</option>
              <option value="verify-full">verify-full</option>
            </select>
          </div>
        </div>
        <label>或直接粘贴完整连接串（可选，填写后优先于上方分项字段）</label>
        <input id="databaseUrl" placeholder="postgresql://postgres:secret@127.0.0.1:5432/postgres?sslmode=prefer" />
        <div id="db-test-result" style="margin-top:10px;font-size:12px;color:var(--muted)">
          要求 PostgreSQL 15+ 且具备 pgcrypto、uuid-ossp 扩展；多租户自动建库需 SUPERUSER 或 CREATEDB + CREATEROLE 权限。
        </div>
      </div>

      <div class="grid">
        <div>
          <label>规格预设档位</label>
          <select id="tier"></select>
        </div>
        <div>
          <label>服务器内网 IP</label>
          <input id="ip" placeholder="127.0.0.1" />
        </div>
        <div>
          <label>API 网关域名</label>
          <input id="apiDomain" placeholder="api.localhost" />
        </div>
        <div>
          <label>控制台 (Studio) 域名</label>
          <input id="studioDomain" placeholder="studio.localhost" />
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
  function esc(value) {
    return String(value).replace(/[&<>"']/g, function(ch) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch];
    });
  }

  const dbModeEl = document.getElementById("dbMode");
  const extPanelEl = document.getElementById("external-db-panel");

  function collectExternalDbInput() {
    const rawUrl = document.getElementById("databaseUrl").value.trim();
    if (rawUrl) {
      return { databaseUrl: rawUrl };
    }
    return {
      host: document.getElementById("dbHost").value.trim(),
      port: Number(document.getElementById("dbPort").value || "5432"),
      database: document.getElementById("dbName").value.trim(),
      username: document.getElementById("dbUser").value.trim(),
      password: document.getElementById("dbPassword").value,
      sslMode: document.getElementById("dbSslMode").value
    };
  }

  async function refreshPreflight() {
    const mode = dbModeEl.value;
    const res = await fetch("/api/preflight?databaseMode=" + encodeURIComponent(mode), { headers });
    const data = await res.json();
    const compat = data.compatibility;
    const badge = document.getElementById("status-badge");
    badge.textContent = compat.supported ? "预检通过" : "存在阻断项";
    badge.className = "badge " + (compat.supported ? "ok" : "err");

    if (!document.getElementById("ip").value) {
      document.getElementById("ip").value = data.state.hostIp;
      document.getElementById("apiDomain").value = "api." + data.state.hostIp + ".nip.io";
      document.getElementById("studioDomain").value = "studio." + data.state.hostIp + ".nip.io";
    }

    const items = [
      ["操作系统", compat.prettyName + " (" + compat.distroFamily + ")"],
      ["架构与内存页", compat.architecture + " / " + (compat.pageSizeBytes / 1024) + "KB Page"],
      ["容器运行时", compat.containerRuntime + " (systemd .service)"],
      ["数据库模式", mode === "external" ? "对接已有 PostgreSQL" : "默认内置安装 PostgreSQL"],
      ["可用内存 / 磁盘", data.state.totalMemoryGb + " GB / " + data.state.freeDiskGb + " GB"]
    ];
    document.getElementById("preflight-grid").innerHTML = items.map(([k, v]) =>
      '<div class="pill"><div style="color:var(--muted);margin-bottom:4px">' + esc(k) + '</div><b>' + esc(v) + '</b></div>'
    ).join("");

    const notes = [...compat.blockers.map(b => "❌ " + b), ...compat.warnings.map(w => "ℹ️ " + w)];
    document.getElementById("preflight-notes").innerHTML = notes.map(esc).join("<br/>");

    const tierSel = document.getElementById("tier");
    if (!tierSel.innerHTML) {
      tierSel.innerHTML = data.state.presets.map(p =>
        '<option value="' + esc(p.tier) + '"' + (p.tier === data.state.recommendedTier ? " selected" : "") + '>' +
        esc(p.labelZh) + " — PG shared_buffers=" + esc(p.postgresSharedBuffersMb) + "MB</option>"
      ).join("");
    }

    const addonsEl = document.getElementById("addons-list");
    if (!addonsEl.innerHTML) {
      if (data.state.detectedAddons.length === 0) {
        addonsEl.innerHTML = '<div class="pill">addons/ 目录暂未放入可选扩展包（可安装后在控制台热装）</div>';
      } else {
        addonsEl.innerHTML = data.state.detectedAddons.map(a =>
          '<label class="pill" style="display:flex;align-items:center;gap:8px;margin:0"><input type="checkbox" class="addon-cb" value="' + esc(a) + '" checked style="width:auto"/>' + esc(a) + '</label>'
        ).join("");
      }
    }
  }

  dbModeEl.onchange = () => {
    extPanelEl.style.display = dbModeEl.value === "external" ? "block" : "none";
    exported = false;
    document.getElementById("btn-exec").disabled = true;
    refreshPreflight();
  };

  document.getElementById("btn-test-db").onclick = async () => {
    const out = document.getElementById("db-test-result");
    out.textContent = "正在连接并探测已有 PostgreSQL 版本、角色权限与扩展...";
    const res = await fetch("/api/test-db", {
      method: "POST",
      headers,
      body: JSON.stringify(collectExternalDbInput())
    });
    const data = await res.json();
    if (!res.ok) {
      out.innerHTML = '<span style="color:var(--danger)">❌ 参数校验失败：' + esc(data.error || "无效连接信息") + "</span>";
      return;
    }
    const rep = data.report;
    const lines = [];
    if (rep.ready) {
      lines.push('<span style="color:var(--brand)">✅ 连接预检通过 (' + esc(data.normalized.redactedDatabaseUrl) + " · PG " + esc(rep.serverVersionText || rep.majorVersion) + ")</span>");
    } else {
      lines.push('<span style="color:var(--danger)">❌ 预检未通过 (' + esc(data.normalized.redactedDatabaseUrl) + ")</span>");
    }
    rep.blockers.forEach(b => lines.push("❌ " + esc(b)));
    rep.warnings.forEach(w => lines.push("⚠️ " + esc(w)));
    out.innerHTML = lines.join("<br/>");
  };

  document.getElementById("btn-plan").onclick = async () => {
    const selectedAddons = Array.from(document.querySelectorAll(".addon-cb:checked")).map(el => el.value);
    const databaseMode = dbModeEl.value;
    const body = {
      tier: document.getElementById("tier").value,
      internalIp: document.getElementById("ip").value,
      apiDomain: document.getElementById("apiDomain").value,
      studioDomain: document.getElementById("studioDomain").value,
      databaseMode,
      ...(databaseMode === "external" ? { externalDatabase: collectExternalDbInput() } : {}),
      selectedAddons
    };
    const res = await fetch("/api/export-plan", { method: "POST", headers, body: JSON.stringify(body) });
    const data = await res.json();
    const box = document.getElementById("output-box");
    box.style.display = "block";
    if (!res.ok) {
      box.textContent = "配置校验失败: " + (data.error || "请检查数据库参数");
      return;
    }
    box.textContent = "=== 应急凭据（请立即离线保存）===\\n" + data.credentialsSummary + "\\n\\n" + data.installYaml;
    exported = true;
    document.getElementById("btn-exec").disabled = false;
  };

  document.getElementById("btn-exec").onclick = async () => {
    if (!exported) return;
    const button = document.getElementById("btn-exec");
    button.disabled = true;
    const box = document.getElementById("output-box");
    try {
      const res = await fetch("/api/execute", { method: "POST", headers });
      const data = await res.json();
      if (!res.ok) {
        box.textContent += "\n\n[部署失败] " + (data.error || data.message || ("HTTP " + res.status));
        button.disabled = false;
        return;
      }
      box.textContent += "\n\n[部署完成] " + data.message + " — 临时安装向导端口即将自动销毁。";
      setTimeout(() => fetch("/api/teardown", { method: "POST", headers }).catch(() => {}), 800);
    } catch (error) {
      box.textContent += "\n\n[部署失败] " + String(error);
      button.disabled = false;
    }
  };

  refreshPreflight();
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
  const probeExternalDb = options.probeExternalDatabase ?? probeLiveExternalPostgres;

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
        const requestedDbMode: OfflineDatabaseMode =
          url.searchParams.get("databaseMode") === "external" ? "external" : "bundled";
        const compatibility = await probeLiveHostCompatibility(
          undefined,
          bundleRoot,
          requestedDbMode,
        );
        const addonsDir = path.join(bundleRoot, "addons");
        const entries = await readdir(addonsDir).catch(() => []);
        const detectedAddons = entries.filter((name) => name.endsWith(".tar.xz") || name.endsWith(".tar.zst") || name.endsWith(".tar.gz"));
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
          defaultDatabaseMode: "bundled",
          presets: sizing.presets,
        };
        return Response.json({ compatibility, state });
      }

      if (request.method === "POST" && url.pathname === "/api/test-db") {
        let body: ExternalPostgresConnectionInput;
        try {
          body = (await request.json()) as ExternalPostgresConnectionInput;
        } catch {
          return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
        }

        let normalized: NormalizedExternalPostgresConfig;
        try {
          normalized = normalizeExternalPostgresConnection(body);
        } catch (error) {
          return Response.json(
            { error: error instanceof Error ? error.message : String(error) },
            { status: 400 },
          );
        }

        const probeResult = await probeExternalDb(normalized.databaseUrl);
        const report: ExternalPostgresPreflightReport = evaluateExternalPostgresPreflight(probeResult);
        return Response.json({
          normalized: {
            host: normalized.host,
            port: normalized.port,
            database: normalized.database,
            username: normalized.username,
            sslMode: normalized.sslMode,
            redactedDatabaseUrl: normalized.redactedDatabaseUrl,
          },
          report,
        });
      }

      if (request.method === "POST" && url.pathname === "/api/export-plan") {
        const body = (await request.json()) as {
          tier?: string;
          internalIp?: string;
          apiDomain?: string;
          studioDomain?: string;
          databaseMode?: OfflineDatabaseMode;
          externalDatabase?: ExternalPostgresConnectionInput;
          selectedAddons?: string[];
        };
        const databaseMode: OfflineDatabaseMode =
          body.databaseMode === "external" ? "external" : "bundled";
        let normalizedExternalDb: NormalizedExternalPostgresConfig | null = null;
        if (databaseMode === "external") {
          try {
            normalizedExternalDb = normalizeExternalPostgresConnection(body.externalDatabase ?? {});
          } catch (error) {
            return Response.json(
              { error: error instanceof Error ? error.message : String(error) },
              { status: 400 },
            );
          }
        }

        const sizing = computeBootstrapSizingPresets(os.totalmem());
        const preset = sizing.presets.find((p) => p.tier === body.tier) ?? sizing.presets[0]!;
        const internalIp = (body.internalIp ?? detectPrimaryIpv4()).trim();
        const apiDomain = (body.apiDomain ?? `api.${internalIp}.nip.io`).trim();
        const studioDomain = (body.studioDomain ?? `studio.${internalIp}.nip.io`).trim();
        const dashboardPassword = generateRandomSecret(20);
        const bundledPostgresPassword = generateRandomSecret(24);
        const jwtSecret = generateRandomSecret(40);

        const plan: InstallInputValues =
          normalizedExternalDb !== null
            ? {
                SUPACLOUD_DEPLOYMENT_PROFILE: "external",
                SUPACLOUD_DATABASE_URL: normalizedExternalDb.databaseUrl,
                INTERNAL_IP: internalIp,
                SUPABASE_PUBLIC_DOMAIN: apiDomain,
                SUPABASE_STUDIO_DOMAIN: studioDomain,
                DASHBOARD_USERNAME: "admin",
                DASHBOARD_PASSWORD: dashboardPassword,
                ...(normalizedExternalDb.password
                  ? { POSTGRES_PASSWORD: normalizedExternalDb.password }
                  : {}),
                GRAFANA_PASSWORD: dashboardPassword,
                JWT_SECRET: jwtSecret,
                S3_STORAGE_TYPE: "juicefs",
                SUPACLOUD_LOGS_ENABLED: "true",
                VICTORIALOGS_RETENTION: preset.victoriaLogsRetention,
              }
            : {
                SUPACLOUD_DEPLOYMENT_PROFILE: "podman",
                INTERNAL_IP: internalIp,
                SUPABASE_PUBLIC_DOMAIN: apiDomain,
                SUPABASE_STUDIO_DOMAIN: studioDomain,
                DASHBOARD_USERNAME: "admin",
                DASHBOARD_PASSWORD: dashboardPassword,
                POSTGRES_PASSWORD: bundledPostgresPassword,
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
        const installYaml = renderInstallYamlSummary(
          plan,
          latestAddons,
          preset.tier,
          normalizedExternalDb,
        );
        const credentialsSummary = [
          `Studio URL: https://${studioDomain}`,
          `API Gateway: https://${apiDomain}`,
          `Dashboard Admin User: admin`,
          `Dashboard Password: ${dashboardPassword}`,
          normalizedExternalDb !== null
            ? `Database Mode: external (${normalizedExternalDb.redactedDatabaseUrl}, local supacloud-postgres.service disabled)`
            : `PostgreSQL Superuser Password (bundled): ${bundledPostgresPassword}`,
        ].join("\n");

        return Response.json({
          databaseMode,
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
        if (!options.onExecuteInstall) {
          return Response.json(
            { error: "Bootstrap UI execution callback is not configured; refusing to report a no-op install as completed" },
            { status: 501 },
          );
        }
        try {
          await options.onExecuteInstall(latestPlan, latestAddons);
        } catch (error: unknown) {
          return Response.json(
            {
              error: "Offline installation failed",
              detail: error instanceof Error ? error.message : String(error),
            },
            { status: 500 },
          );
        }
        return Response.json({
          status: "completed",
          databaseMode: latestPlan.SUPACLOUD_DEPLOYMENT_PROFILE === "external" ? "external" : "bundled",
          message: "Offline installation completed and verified; bootstrap setup port scheduled for auto-teardown",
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

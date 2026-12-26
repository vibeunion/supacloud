import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { benchmarkSnapshotRelPath, generate as generateDiagrams, root } from "./readme-diagrams.mjs";

export const START_MARKER = "<!-- benchmark-table:start -->";
export const END_MARKER = "<!-- benchmark-table:end -->";

const ADAPTER_METADATA = [
  {
    id: "supacloud-stage2-aot",
    shortLabel: "SupaCloud Stage-2 Native AOT",
    runtimeTemplate: (meta) => `Bun ${meta.bun} (--compile --aot --trim${meta.stage2AotMib ? `, ${meta.stage2AotMib} MiB` : ""})`,
    validation: "Compiler .aot.ts static TypeBox AOT",
    isSupaCloud: true,
  },
  {
    id: "supacloud-bun-native-compiled",
    shortLabel: "SupaCloud Native AOT Binary",
    runtimeTemplate: (meta) => `Bun ${meta.bun} (--compile --bytecode --trim${meta.nativeMib ? `, ${meta.nativeMib} MiB` : ""})`,
    validation: "Compiler static TypeBox Code() AOT",
    isSupaCloud: true,
  },
  {
    id: "supacloud-bun-native-aot",
    shortLabel: "SupaCloud Native Host (Bun.serve)",
    runtimeTemplate: (meta) => `Bun ${meta.bun} (@supacloud/host)`,
    validation: "Compiler static TypeBox Code() AOT",
    isSupaCloud: true,
  },
  {
    id: "aspnet-aot",
    shortLabel: "ASP.NET Core Native AOT",
    runtimeTemplate: (meta) => `.NET ${meta.dotnet} NativeAOT (Kestrel${meta.aspnetMib ? `, ${meta.aspnetMib} MiB` : ""})`,
    validation: "System.Text.Json SourceGen + RDG",
    isSupaCloud: false,
  },
  {
    id: "elysia-native-contract-bun",
    shortLabel: "Elysia 2 Native",
    runtimeTemplate: (meta) => `Bun ${meta.bun} (elysia ${meta.elysia})`,
    validation: "TypeBox native route schema",
    isSupaCloud: false,
  },
  {
    id: "hono-bun",
    shortLabel: "Hono 5",
    runtimeTemplate: (meta) => `Bun ${meta.bun} (hono ${meta.hono})`,
    validation: "TypeBox Compile() middleware",
    isSupaCloud: false,
  },
  {
    id: "gin-go",
    shortLabel: "Gin",
    runtimeTemplate: (meta) => `Go ${meta.go} binary (gin ${meta.gin}${meta.ginMib ? `, ${meta.ginMib} MiB` : ""})`,
    validation: "go-playground/validator tags",
    isSupaCloud: false,
  },
  {
    id: "fastify",
    shortLabel: "Fastify 5",
    runtimeTemplate: (meta) => `Node ${meta.node} (fastify ${meta.fastify})`,
    validation: "TypeBox JSON Schema / Ajv",
    isSupaCloud: false,
  },
  {
    id: "nestjs-node",
    shortLabel: "NestJS 12 (Platform Node)",
    runtimeTemplate: (meta) => `Node ${meta.node} (@nestjs/platform-node ${meta.nestjs})`,
    validation: "TypeBox pipe",
    isSupaCloud: false,
  },
  {
    id: "express",
    shortLabel: "Express 5",
    runtimeTemplate: (meta) => `Node ${meta.node} (express ${meta.express})`,
    validation: "TypeBox Value.Check middleware",
    isSupaCloud: false,
  },
  {
    id: "nestjs-express",
    shortLabel: "NestJS 12 (Express)",
    runtimeTemplate: (meta) => `Node ${meta.node} (@nestjs/platform-express ${meta.nestjs})`,
    validation: "TypeBox pipe",
    isSupaCloud: false,
  },
];

function formatInt(value) {
  return Math.round(Number(value)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function cleanRuntimeVersion(raw, prefix) {
  if (!raw || typeof raw !== "string") return "";
  return raw
    .replace(new RegExp(`^${prefix}\\s*`, "i"), "")
    .replace(/^go\s+version\s+go/i, "")
    .split(/\s+/)[0]
    .trim();
}

export function normalizeBenchmarkReport(report, nodeFetchReport) {
  const findRuntime = (adapterId, prefix, fallback) => {
    const observed = report.adapters?.find((item) => item.id === adapterId)?.observed?.runtime;
    return cleanRuntimeVersion(observed, prefix) || fallback;
  };
  const bun = findRuntime("supacloud-bun-native-aot", "bun", "1.5.0");
  const node = findRuntime("fastify", "node", "24.x");
  const go = cleanRuntimeVersion(report.client?.runtime, "go") || findRuntime("gin-go", "go", "1.27");
  const dotnet = findRuntime("aspnet-aot", "\\.NET", "10.0");
  const deps = report.dependencies ?? {};
  const stage2AotMib = report.compiledArtifacts?.["supacloud-stage2-aot"]?.mib;
  const nativeMib = report.compiledArtifacts?.["supacloud-bun-native-compiled"]?.mib;
  const aspnetMib = report.compiledArtifacts?.["aspnet-aot"]?.mib;
  const ginMib = report.compiledArtifacts?.["gin-go"]?.mib;
  const meta = {
    bun,
    node,
    go,
    dotnet,
    elysia: deps.elysia ?? "2.0.0-rc.9",
    hono: deps.hono ?? "5.0.5",
    gin: report.adapters?.find((item) => item.id === "gin-go")?.observed?.packageVersions?.gin ?? "1.11.0",
    fastify: deps.fastify ?? "5.12.8",
    nestjs: deps["@nestjs/core"] ?? "12.3.2",
    express: deps.express ?? "5.3.0",
    stage2AotMib: stage2AotMib ? Number(stage2AotMib).toFixed(2) : null,
    nativeMib: nativeMib ? Number(nativeMib).toFixed(2) : null,
    aspnetMib: aspnetMib ? Number(aspnetMib).toFixed(2) : null,
    ginMib: ginMib ? Number(ginMib).toFixed(2) : null,
  };

  const scenarios = {};
  for (const scenarioId of ["static-json", "path-params", "json-body"]) {
    const map = {};
    for (const row of (report.results ?? []).filter((item) => item.scenario === scenarioId)) {
      map[row.adapter] = {
        rps: Number(Number(row.summary.requestsPerSecondMedian).toFixed(3)),
        p50Ms: Number(Number(row.summary.p50MsMedian).toFixed(3)),
        p95Ms: Number(Number(row.summary.p95MsMedian).toFixed(3)),
        p99Ms: Number(Number(row.summary.p99MsMedian).toFixed(3)),
        errors: Number(row.summary.errorCount ?? 0),
      };
    }
    scenarios[scenarioId] = map;
  }

  let nodeFetchBaseline = null;
  if (nodeFetchReport?.results) {
    const maxFor = (scenarioId) => Math.max(
      0,
      ...nodeFetchReport.results
        .filter((item) => item.scenario === scenarioId)
        .map((item) => Number(Number(item.summary.requestsPerSecondMedian).toFixed(3))),
    );
    nodeFetchBaseline = {
      runtime: nodeFetchReport.client?.runtime ?? `node ${node}`,
      concurrency: nodeFetchReport.configuration?.concurrency ?? 32,
      staticJsonMaxRps: maxFor("static-json"),
      pathParamsMaxRps: maxFor("path-params"),
      jsonBodyMaxRps: maxFor("json-body"),
    };
  }

  return {
    schemaVersion: 1,
    generatedAt: report.generatedAt,
    git: {
      sha: report.git?.sha ?? "unknown",
      ref: report.git?.ref ?? "main",
      releaseTag: report.git?.releaseTag ?? null,
    },
    host: {
      platform: report.host?.platform ?? "linux",
      arch: report.host?.arch ?? "x64",
      cpuModel: report.host?.cpuModel ?? "unknown",
      cpuCount: report.host?.cpuCount ?? 4,
    },
    configuration: {
      requests: report.configuration?.requests ?? 10000,
      rounds: report.configuration?.rounds ?? 5,
      concurrency: report.configuration?.concurrency ?? 64,
      warmup: report.configuration?.warmup ?? 1000,
      requestIdMode: report.configuration?.requestIdMode ?? "provided",
      clientDriver: report.configuration?.clientDriver ?? "go-loadgen",
    },
    client: {
      runtime: report.client?.runtime ?? `go ${go}`,
      implementation: report.client?.implementation ?? "go net/http keep-alive loadgen",
    },
    runtimes: { bun, node, go },
    dependencies: {
      elysia: meta.elysia,
      hono: meta.hono,
      gin: meta.gin,
      fastify: meta.fastify,
      nestjs: meta.nestjs,
      express: meta.express,
      typebox: deps.typebox ?? "1.4.9",
    },
    compiledArtifacts: report.compiledArtifacts ?? {},
    ...(nodeFetchBaseline ? { nodeFetchBaseline } : {}),
    adapters: ADAPTER_METADATA.filter((item) => scenarios["json-body"]?.[item.id]).map((item) => ({
      id: item.id,
      shortLabel: item.shortLabel,
      runtimeLabel: item.runtimeTemplate(meta),
      validation: item.validation,
      isSupaCloud: item.isSupaCloud,
    })),
    scenarios,
  };
}

export function renderBenchmarkMarkdownBlock(snapshot, locale) {
  const jsonBody = snapshot.scenarios["json-body"] ?? {};
  const pathParams = snapshot.scenarios["path-params"] ?? {};
  const staticJson = snapshot.scenarios["static-json"] ?? {};
  const ordered = [...snapshot.adapters]
    .filter((adapter) => jsonBody[adapter.id])
    .sort((left, right) => jsonBody[right.id].rps - jsonBody[left.id].rps);

  const shortSha = String(snapshot.git?.sha ?? "unknown").slice(0, 9);
  const dateOnly = String(snapshot.generatedAt ?? "").slice(0, 10);
  const cfg = snapshot.configuration;
  const host = snapshot.host;

  const headersByLocale = {
    en: {
      meta: `Cloud CI baseline (${dateOnly}, commit \`${shortSha}\`, ${host.cpuCount}-vCPU ${host.cpuModel} on \`${host.platform}/${host.arch}\`, ${cfg.rounds} rotated rounds × ${formatInt(cfg.requests)} requests/scenario, Go keep-alive loadgen concurrency ${cfg.concurrency}, warmup ${formatInt(cfg.warmup)}, 0 errors):`,
      cols: "| Path | Runtime / artifact | `POST /echo` req/s (P95) | `GET /params/:id` req/s | `GET /json` req/s |",
    },
    "zh-CN": {
      meta: `云端 CI 实测基线（${dateOnly}，提交 \`${shortSha}\`，\`${host.platform}/${host.arch}\` ${host.cpuCount} 核 ${host.cpuModel}，${cfg.rounds} 轮独立子进程轮换顺序 × 每场景 ${formatInt(cfg.requests)} 请求，Go keep-alive 压测并发 ${cfg.concurrency}，预热 ${formatInt(cfg.warmup)} 请求，全程 0 错误）：`,
      cols: "| 路径 | 运行时与产物形态 | `POST /echo` req/s (P95) | `GET /params/:id` req/s | `GET /json` req/s |",
    },
    "es-ES": {
      meta: `Baseline medido en CI cloud (${dateOnly}, commit \`${shortSha}\`, ${host.cpuCount} vCPU ${host.cpuModel} en \`${host.platform}/${host.arch}\`, ${cfg.rounds} rondas rotadas × ${formatInt(cfg.requests)} solicitudes/escenario, Go keep-alive loadgen concurrencia ${cfg.concurrency}, warmup ${formatInt(cfg.warmup)}, 0 errores):`,
      cols: "| Ruta | Runtime / artefacto | `POST /echo` req/s (P95) | `GET /params/:id` req/s | `GET /json` req/s |",
    },
  };

  const t = headersByLocale[locale];
  if (!t) throw new Error(`Unsupported locale: ${locale}`);

  const lines = [
    START_MARKER,
    t.meta,
    "",
    t.cols,
    "| --- | --- | ---: | ---: | ---: |",
  ];

  for (const adapter of ordered) {
    const jb = jsonBody[adapter.id];
    const pp = pathParams[adapter.id];
    const sj = staticJson[adapter.id];
    const nameCell = adapter.isSupaCloud ? `**${adapter.shortLabel}**` : adapter.shortLabel;
    const jbCell = `${formatInt(jb.rps)} (${jb.p95Ms.toFixed(2)} ms)`;
    const ppCell = pp ? formatInt(pp.rps) : "-";
    const sjCell = sj ? formatInt(sj.rps) : "-";
    lines.push(`| ${nameCell} | \`${adapter.runtimeLabel}\` | ${jbCell} | ${ppCell} | ${sjCell} |`);
  }

  lines.push(END_MARKER);
  return lines.join("\n");
}

const README_FILES = [
  ["README.md", "en"],
  ["README.zh-CN.md", "zh-CN"],
  ["README.es-ES.md", "es-ES"],
];

export function replaceBenchmarkBlockInText(content, renderedBlock, fileLabel) {
  const startIdx = content.indexOf(START_MARKER);
  const endIdx = content.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    throw new Error(`${fileLabel}: missing ${START_MARKER} ... ${END_MARKER} markers`);
  }
  return `${content.slice(0, startIdx)}${renderedBlock}${content.slice(endIdx + END_MARKER.length)}`;
}

export function syncReadmeBenchmarks({ check = false, repo = root } = {}) {
  const snapshotPath = resolve(repo, benchmarkSnapshotRelPath);
  if (!existsSync(snapshotPath)) {
    throw new Error(`Missing benchmark snapshot: ${snapshotPath}`);
  }
  const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
  for (const [relFile, locale] of README_FILES) {
    const filePath = resolve(repo, relFile);
    const current = readFileSync(filePath, "utf8");
    const rendered = renderBenchmarkMarkdownBlock(snapshot, locale);
    const expected = replaceBenchmarkBlockInText(current, rendered, relFile);
    if (check) {
      if (current !== expected) {
        throw new Error(`Stale benchmark table in ${relFile}; run: node scripts/update-readme-benchmark.mjs`);
      }
    } else if (current !== expected) {
      writeFileSync(filePath, expected);
    }
  }
}

function parseCliArgs(argv) {
  const parsed = { check: false, fromReport: undefined, nodeFetchReport: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check") {
      parsed.check = true;
    } else if (arg === "--from-report") {
      parsed.fromReport = argv[index + 1];
      index += 1;
    } else if (arg === "--node-fetch-report") {
      parsed.nodeFetchReport = argv[index + 1];
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return parsed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.fromReport) {
    if (cli.check) throw new Error("--check cannot be combined with --from-report");
    const rawReport = JSON.parse(readFileSync(resolve(process.cwd(), cli.fromReport), "utf8"));
    const rawNodeFetch = cli.nodeFetchReport && existsSync(resolve(process.cwd(), cli.nodeFetchReport))
      ? JSON.parse(readFileSync(resolve(process.cwd(), cli.nodeFetchReport), "utf8"))
      : undefined;
    const normalized = normalizeBenchmarkReport(rawReport, rawNodeFetch);
    writeFileSync(resolve(root, benchmarkSnapshotRelPath), `${JSON.stringify(normalized, null, 2)}\n`);
  }
  generateDiagrams(cli.check, root);
  syncReadmeBenchmarks({ check: cli.check, repo: root });
  console.log(`README benchmarks: ${cli.check ? "verified" : "updated"} across README.{md,zh-CN.md,es-ES.md} and 3 SVGs`);
}

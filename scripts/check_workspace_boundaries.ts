import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export interface ProjectConfig {
  name: string;
  tags: string[];
  path: string;
  dependencies: string[];
}

export interface BoundaryRule {
  sourceTag: string;
  bannedDependenciesWithTags?: string[];
  onlyDependOnLibsWithTags?: string[];
  description?: string;
}

export interface WorkspaceInventory {
  projects: Map<string, ProjectConfig>;
  errors: string[];
}

export const WORKSPACE_BOUNDARY_RULES: BoundaryRule[] = [
  {
    sourceTag: "type:compiler",
    bannedDependenciesWithTags: ["type:runtime", "type:api", "type:app", "type:cli", "type:framework"],
    description: "Compiler must remain a pure AST analysis tool and cannot depend on runtime or app packages.",
  },
  {
    sourceTag: "type:framework",
    bannedDependenciesWithTags: ["type:runtime", "type:api", "type:app", "type:cli", "type:compiler"],
    description: "Core framework metadata (@supacloud/app) must not depend on runtime, API, or compiler.",
  },
  {
    sourceTag: "type:database",
    bannedDependenciesWithTags: ["type:runtime", "type:api", "type:app", "type:cli", "type:compiler"],
    description: "Database core (@supacloud/db) must not depend on runtime, API, or CLI.",
  },
  {
    sourceTag: "type:client",
    bannedDependenciesWithTags: ["type:runtime", "type:api", "type:app", "type:cli", "type:admin"],
    description: "SDK client (@supacloud/js) must remain lightweight and cannot depend on server packages.",
  },
  {
    sourceTag: "type:runtime",
    bannedDependenciesWithTags: ["type:cli", "type:app", "type:admin", "type:api", "type:compiler"],
    description: "Runtimes must not depend on UI, control-plane API, CLI, admin operations, or the compiler.",
  },
  {
    sourceTag: "type:api",
    bannedDependenciesWithTags: ["type:app", "type:cli", "type:admin", "type:distribution", "type:compiler"],
    description: "Control-plane APIs may depend on platform libraries, but not UI, packaging, CLI, or compiler surfaces.",
  },
  {
    sourceTag: "type:app",
    bannedDependenciesWithTags: ["type:api", "type:runtime", "type:database", "type:admin", "type:cli", "type:distribution", "type:compiler"],
    description: "Web applications consume client contracts and must not import server, database, packaging, or compiler surfaces.",
  },
  {
    sourceTag: "type:distribution",
    onlyDependOnLibsWithTags: ["type:admin", "type:cli"],
    description: "The distribution package is a thin packaging facade over the supported admin and project CLI entrypoints.",
  },
];

const REQUIRED_PACKAGE_TAGS: Record<string, string[]> = {
  "@supacloud/edge-runtime": ["scope:runtime", "type:runtime"],
  "web-console": ["scope:cloud", "type:app"],
  "@supacloud/db": ["scope:core", "type:database"],
};

const FOUNDATIONAL_RUST_CRATES = new Set([
  "supacloud-contracts",
  "supacloud-runtime-core",
  "supacloud-dataplane-core",
  "supacloud-fs-authority",
  "supacloud-realtime-core",
  "supacloud-image-core",
]);

const DAEMON_AND_SERVICE_RUST_CRATES = new Set([
  "supacloud-data-gateway",
  "supacloud-realtime-gateway",
  "supacloud-control-bff",
  "supacloud-studio-host",
  "supacloud-worker-supervisor",
  "supacloud-edge-supervisor",
  "supacloud-opsd",
  "supacloud-standalone",
  "supacloud-pingap-edge",
  "supacloud-platformd",
  "supacloud-ai-gateway",
  "supacloud-image-gateway",
]);

async function fileExists(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    return s.isFile();
  } catch {
    return false;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

export const AGENTS_MD_MAX_BYTES = 7000;

const ANGULAR_FREE_APP_ENTRIES = [
  "packages/app/src/index.ts",
  "packages/app/src/core.ts",
  "packages/app/src/http.ts",
] as const;

const RUNTIME_ONLY_APP_MODULES = new Set([
  "./runtime",
  "./runtime.js",
  "./runtime.ts",
  "./http_client",
  "./http_client.js",
  "./http_client.ts",
  "./inject",
  "./inject.js",
  "./inject.ts",
  "./bun",
  "./bun.js",
  "./bun.ts",
  "./testing",
  "./testing.js",
  "./testing.ts",
]);

const RUNTIME_ONLY_APP_EXPORTS = [
  "HttpClient",
  "provideHttpClient",
  "inject",
  "TestBed",
  "bootstrapBun",
] as const;

const ZENSTACK_ISOLATED_DB_FILES = [
  "packages/db/src/index.ts",
  "packages/db/src/catalog.ts",
  "packages/db/src/reconcile.ts",
  "packages/db/src/policy-rls.ts",
  "packages/db/src/lint.ts",
] as const;

function stripJsAndSqlComments(source: string, mode: "ts" | "sql"): string {
  const withoutBlocks = source.replace(/\/\*[\s\S]*?\*\//g, " ");
  return mode === "sql"
    ? withoutBlocks.replace(/--[^\n]*(?:\n|$)/g, "\n")
    : withoutBlocks.replace(/(?:^|[^:])\/\/[^\n]*(?:\n|$)/g, "\n");
}

function extractModuleSpecifiers(tsSource: string): string[] {
  const stripped = stripJsAndSqlComments(tsSource, "ts");
  const specifiers = new Set<string>();
  for (const match of stripped.matchAll(/(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g)) {
    const spec = match[1];
    if (spec) specifiers.add(spec);
  }
  for (const match of stripped.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    const spec = match[1];
    if (spec) specifiers.add(spec);
  }
  return [...specifiers];
}

function extractNamedExports(tsSource: string): Set<string> {
  const stripped = stripJsAndSqlComments(tsSource, "ts");
  const exported = new Set<string>();
  for (const match of stripped.matchAll(/\bexport\s+(?!type\b)\{([^}]+)\}/g)) {
    const list = match[1];
    if (!list) continue;
    for (const rawItem of list.split(",")) {
      const cleaned = rawItem.replace(/\btype\s+/g, "").trim();
      if (!cleaned) continue;
      const parts = cleaned.split(/\s+as\s+/);
      const alias = (parts[1] ?? parts[0] ?? "").trim();
      if (alias) exported.add(alias);
    }
  }
  return exported;
}

function extractInterfaceBody(tsSource: string, interfaceName: string): string | null {
  const stripped = stripJsAndSqlComments(tsSource, "ts");
  const headerRegex = new RegExp(`\\binterface\\s+${interfaceName}\\b[^{]*\\{`, "m");
  const match = headerRegex.exec(stripped);
  if (!match) return null;
  const openBrace = match.index + match[0].length - 1;
  let depth = 0;
  for (let i = openBrace; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return stripped.slice(openBrace + 1, i);
    }
  }
  return null;
}

function extractMarkdownRelativeLinks(markdown: string): string[] {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, "");
  const targets: string[] = [];
  for (const match of withoutFences.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    const rawTarget = (match[1] ?? "").trim();
    if (!rawTarget || rawTarget.startsWith("#") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget)) {
      continue;
    }
    const pathPart = (rawTarget.split("#")[0] ?? "").trim();
    if (pathPart) targets.push(pathPart);
  }
  return targets;
}

export interface AgentGuardrailCheckOptions {
  readonly maxAgentsMdBytes?: number;
}

/**
 * Enforces structural rules formerly carried only as prose in `AGENTS.md`.
 * Every diagnostic names the concrete file, package, or command to use instead.
 */
export async function checkAgentStructuralGuardrails(
  repoRoot: string,
  options: AgentGuardrailCheckOptions = {},
): Promise<string[]> {
  const errors: string[] = [];
  const maxBytes = options.maxAgentsMdBytes ?? AGENTS_MD_MAX_BYTES;

  // 1. @supacloud/app Angular-free entrypoints (., ./core, ./http)
  for (const relPath of ANGULAR_FREE_APP_ENTRIES) {
    const fullPath = join(repoRoot, relPath);
    if (!(await fileExists(fullPath))) continue;
    const source = await readFile(fullPath, "utf8");
    const specifiers = extractModuleSpecifiers(source);
    for (const spec of specifiers) {
      if (spec === "@angular/core" || spec.startsWith("@angular/") || spec === "node:async_hooks" || RUNTIME_ONLY_APP_MODULES.has(spec)) {
        errors.push(
          `[App Entrypoint Boundary] "${relPath}" imports "${spec}". Keep @supacloud/app, @supacloud/app/core, and @supacloud/app/http free of @angular/core and node:async_hooks; put Angular injector adapters in "packages/app/src/runtime.ts" (@supacloud/app/runtime) instead.`,
        );
      }
    }
    const exportedNames = extractNamedExports(source);
    for (const forbidden of RUNTIME_ONLY_APP_EXPORTS) {
      if (exportedNames.has(forbidden)) {
        errors.push(
          `[App Entrypoint Boundary] "${relPath}" exports "${forbidden}". Export inject-based runtime APIs (${RUNTIME_ONLY_APP_EXPORTS.join(", ")}) only from "packages/app/src/runtime.ts" (@supacloud/app/runtime).`,
        );
      }
    }
  }

  // 2. createApplication options must never expose an `injector` field
  for (const [relPath, iface] of [
    ["packages/host/src/bun-native.ts", "BunNativeApplicationOptions"],
  ] as const) {
    const fullPath = join(repoRoot, relPath);
    if (!(await fileExists(fullPath))) continue;
    const body = extractInterfaceBody(await readFile(fullPath, "utf8"), iface);
    if (body && /(?:^|[;\n])\s*(?:readonly\s+)?injector\s*[?:]/m.test(body)) {
      errors.push(
        `[Static DI Freeze] "${relPath}" (${iface}) declares an "injector" option. Do not expose runtime Angular injectors on createApplication; wire providers statically through @Module and compileApplication() in @supacloud/compiler.`,
      );
    }
  }

  // 3. Two command ledgers stay separate (tenant bootstrap vs application execution ledger)
  const bootstrapSqlPath = join(repoRoot, "crates/meta-db/sql/sql-modules/commands-public.sql");
  if (await fileExists(bootstrapSqlPath)) {
    const sql = stripJsAndSqlComments(await readFile(bootstrapSqlPath, "utf8"), "sql");
    if (/\bexecution_receipts\b|\bexecution_audit\b/i.test(sql)) {
      errors.push(
        `[Command Ledger Boundary] "crates/meta-db/sql/sql-modules/commands-public.sql" references application ledger tables (execution_receipts / execution_audit). Keep tenant bootstrap "supacloud_commands.receipts" separate from application tables owned by "packages/db/src/command-schema.ts".`,
      );
    }
  }

  const appLedgerPath = join(repoRoot, "packages/db/src/command-schema.ts");
  if (await fileExists(appLedgerPath)) {
    const tsSource = stripJsAndSqlComments(await readFile(appLedgerPath, "utf8"), "ts");
    if (/\b(?:CREATE|ALTER|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?supacloud_commands\.receipts\b/i.test(tsSource)) {
      errors.push(
        `[Command Ledger Boundary] "packages/db/src/command-schema.ts" mutates tenant bootstrap table "supacloud_commands.receipts". Keep application "supacloud_commands.execution_receipts" / "execution_audit" separate from control-plane SQL in "crates/meta-db/sql/sql-modules/commands-public.sql".`,
      );
    }
  }

  // 4. @supacloud/db catalog / RLS / lint files stay free of ZenStack & Kysely
  for (const relPath of ZENSTACK_ISOLATED_DB_FILES) {
    const fullPath = join(repoRoot, relPath);
    if (!(await fileExists(fullPath))) continue;
    const specifiers = extractModuleSpecifiers(await readFile(fullPath, "utf8"));
    for (const spec of specifiers) {
      if (
        spec === "@supacloud/db-zenstack"
        || spec.startsWith("@supacloud/db-zenstack/")
        || spec.startsWith("@zenstackhq/")
        || spec === "kysely"
        || spec.startsWith("kysely/")
      ) {
        errors.push(
          `[Database Adapter Boundary] "${relPath}" imports "${spec}". Keep catalog, RLS, and SQL governance in @supacloud/db independent of ZenStack/Kysely; place ORM/policy adapter code in "packages/db-zenstack" (@supacloud/db-zenstack).`,
        );
      }
    }
  }

  // 5. AGENTS.md link integrity & context-window budget ratchet
  const agentsMdPath = join(repoRoot, "AGENTS.md");
  if (await fileExists(agentsMdPath)) {
    const content = await readFile(agentsMdPath, "utf8");
    const byteLength = Buffer.byteLength(content, "utf8");
    if (byteLength > maxBytes) {
      errors.push(
        `[Agent Prose Budget] "AGENTS.md" is ${byteLength} bytes (max ${maxBytes} bytes). Encode enforceable rules in @supacloud/compiler or scripts/check_workspace_boundaries.ts, and move subsystem details to docs/ or packages/cli/skills/supacloud/.`,
      );
    }
    for (const relTarget of extractMarkdownRelativeLinks(content)) {
      if (!(await pathExists(join(repoRoot, relTarget)))) {
        errors.push(
          `[Agent Doc Drift] "AGENTS.md" links to missing path "${relTarget}". Update or remove stale path references in AGENTS.md.`,
        );
      }
    }
  }

  // 6. Rust <-> TypeScript one-way CLI boundary & cross-language golden vector parity ratchets
  const nativeCliPath = join(repoRoot, "packages/cli/src/native-cli.ts");
  if (await fileExists(nativeCliPath)) {
    const src = stripJsAndSqlComments(await readFile(nativeCliPath, "utf8"), "ts");
    if (!src.includes("isTsOwnedLocalProjectCliInvocation") || !src.includes("SUPACLOUD_FROM_TS_CLI")) {
      errors.push(
        `[Rust/TS CLI Boundary] "packages/cli/src/native-cli.ts" must guard local TS-owned commands via isTsOwnedLocalProjectCliInvocation and propagate SUPACLOUD_FROM_TS_CLI=1 to prevent TS->Rust->TS subprocess loops.`,
      );
    }
  }

  const compilerBridgePath = join(repoRoot, "crates/cli/src/compiler_bridge.rs");
  if (await fileExists(compilerBridgePath)) {
    const src = await readFile(compilerBridgePath, "utf8");
    if (!src.includes("SUPACLOUD_FROM_TS_CLI") || !src.includes("@supacloud/app/core") || !src.includes("defineSupacloudConfig")) {
      errors.push(
        `[Rust/TS CLI Boundary] "crates/cli/src/compiler_bridge.rs" must enforce SUPACLOUD_FROM_TS_CLI loop prevention and emit @supacloud/app/core + defineSupacloudConfig in scaffold_minimal_app_native.`,
      );
    }
  }

  const contractsDir = join(repoRoot, "crates/contracts/contracts");
  if (await pathExists(contractsDir)) {
    for (const vectorFile of [
      "crates/contracts/contracts/migration-rollback-safety.vectors.json",
      "crates/contracts/contracts/runtime-compat.vectors.json",
      "crates/contracts/contracts/zero-eval-bundle.vectors.json",
    ]) {
      if (!(await fileExists(join(repoRoot, vectorFile)))) {
        errors.push(
          `[Cross-Language Contract Parity] Missing required Rust/TS golden vector file "${vectorFile}".`,
        );
      }
    }
  }

  for (const opsScript of ["scripts/supacloudctl.sh", "scripts/postrust_watchdog.sh"]) {
    const full = join(repoRoot, opsScript);
    if (await fileExists(full)) {
      const text = await readFile(full, "utf8");
      if (!text.includes("SUPACLOUD_PREFER_RUST_OPS:-true")) {
        errors.push(
          `[Rust Ops Authority] "${opsScript}" must default to SUPACLOUD_PREFER_RUST_OPS:-true so installed supacloud-platformd remains the single host authority.`,
        );
      }
    }
  }

  return errors;
}

export async function loadProjects(packagesDir: string): Promise<WorkspaceInventory> {
  const projects = new Map<string, ProjectConfig>();
  const errors: string[] = [];
  const entries = await readdir(packagesDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const pkgDirPath = join(packagesDir, entry.name);
    const pkgJsonPath = join(pkgDirPath, "package.json");
    const projectJsonPath = join(pkgDirPath, "project.json");

    if (!(await fileExists(pkgJsonPath))) {
      errors.push(
        `Directory "packages/${entry.name}" is missing package.json; remove stale/empty package directories or declare a valid workspace package.`,
      );
      continue;
    }

    let pkgJson: {
      name?: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      optionalDependencies?: Record<string, string>;
    } = {};
    try {
      pkgJson = JSON.parse(await readFile(pkgJsonPath, "utf8"));
    } catch (err) {
      errors.push(
        `Package directory "packages/${entry.name}" has a malformed package.json: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    let tags: string[] = [];
    let projectJson: { name?: unknown; tags?: unknown } | undefined;
    try {
      projectJson = JSON.parse(await readFile(projectJsonPath, "utf8")) as { name?: unknown; tags?: unknown };
    } catch {
      errors.push(`Package "${pkgJson.name ?? entry.name}" is missing a valid project.json; every workspace package must declare scope and type tags.`);
    }
    if (projectJson) {
      const name = pkgJson.name ?? entry.name;
      const acceptedProjectNames = new Set([name, `@supacloud/${entry.name}`]);
      if (typeof projectJson.name !== "string" || !acceptedProjectNames.has(projectJson.name)) {
        errors.push(`Package "${name}" project.json name must be "${name}".`);
      }
      if (!Array.isArray(projectJson.tags) || !projectJson.tags.every((tag): tag is string => typeof tag === "string")) {
        errors.push(`Package "${name}" project.json tags must be a string array.`);
      } else {
        tags = projectJson.tags;
        const duplicateTags = tags.filter((tag, index) => tags.indexOf(tag) !== index);
        if (duplicateTags.length > 0) {
          errors.push(`Package "${name}" has duplicate tags: ${[...new Set(duplicateTags)].join(", ")}.`);
        }
        if (tags.filter((tag) => tag.startsWith("scope:")).length !== 1) {
          errors.push(`Package "${name}" must declare exactly one scope:* tag.`);
        }
        if (tags.filter((tag) => tag.startsWith("type:")).length !== 1) {
          errors.push(`Package "${name}" must declare exactly one type:* tag.`);
        }
      }
    }

    const name = pkgJson.name ?? entry.name;
    const optionalPeers = Object.entries(pkgJson.peerDependenciesMeta ?? {})
      .filter(([, meta]) => meta.optional === true)
      .map(([name]) => name);
    const dependencies = [...new Set([
      ...Object.keys({
        ...(pkgJson.dependencies ?? {}),
        ...(pkgJson.devDependencies ?? {}),
        ...(pkgJson.peerDependencies ?? {}),
        ...(pkgJson.optionalDependencies ?? {}),
      }),
    ])].filter((name) => {
      if (name in (pkgJson.peerDependencies ?? {}) && optionalPeers.includes(name)) return false;
      // The required adapter is implemented on top of the core database
      // package. Keep the peer contract while excluding its false cycle from
      // the workspace boundary graph.
      return !(pkgJson.name === "@supacloud/db" && name === "@supacloud/db-zenstack");
    });
    projects.set(name, {
      name,
      tags,
      path: pkgDirPath,
      dependencies,
    });
  }

  return { projects, errors };
}

export async function checkRustCrateBoundaries(cratesDir: string): Promise<string[]> {
  const errors: string[] = [];
  let entries;
  try {
    entries = await readdir(cratesDir, { withFileTypes: true });
  } catch {
    return errors;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const cargoPath = join(cratesDir, entry.name, "Cargo.toml");
    if (!(await fileExists(cargoPath))) continue;
    const raw = await readFile(cargoPath, "utf8");
    const nameMatch = /^\s*name\s*=\s*"([^"]+)"/m.exec(raw);
    const crateName = nameMatch?.[1];
    if (!crateName || !FOUNDATIONAL_RUST_CRATES.has(crateName)) continue;

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("[")) continue;
      const depMatch = /^(supacloud-[A-Za-z0-9_-]+)\s*(?:\.workspace)?\s*=/.exec(trimmed);
      const depCrate = depMatch?.[1];
      if (depCrate && DAEMON_AND_SERVICE_RUST_CRATES.has(depCrate)) {
        errors.push(
          `[Rust Boundary Violation] Foundational crate "${crateName}" must not depend upward on service/daemon crate "${depCrate}".`,
        );
      }
    }
  }

  return errors;
}

export function checkBoundaries(projects: Map<string, ProjectConfig>): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const [packageName, requiredTags] of Object.entries(REQUIRED_PACKAGE_TAGS)) {
    const project = projects.get(packageName);
    if (!project) {
      errors.push(`[Boundary Metadata] Required workspace package "${packageName}" is not present.`);
      continue;
    }
    for (const tag of requiredTags) {
      if (!project.tags.includes(tag)) {
        errors.push(`[Boundary Metadata] Package "${packageName}" must declare tag "${tag}".`);
      }
    }
  }

  for (const [name, project] of projects) {
    const sourceTags = project.tags;
    const allDeps = [...project.dependencies];

    for (const depName of allDeps) {
      const targetProject = projects.get(depName);
      if (!targetProject) continue; // External npm package

      const targetTags = targetProject.tags;

      for (const rule of WORKSPACE_BOUNDARY_RULES) {
        const matchesSource = rule.sourceTag === "*" || sourceTags.includes(rule.sourceTag);
        if (!matchesSource) continue;

        if (rule.bannedDependenciesWithTags) {
          for (const bannedTag of rule.bannedDependenciesWithTags) {
            if (targetTags.includes(bannedTag)) {
              errors.push(
                `[Boundary Violation] Package "${name}" (tags: [${sourceTags.join(", ")}]) must not depend on "${depName}" (tags: [${targetTags.join(", ")}]). Reason: ${rule.description ?? "Banned by tag rule"}`,
              );
            }
          }
        }

        if (rule.onlyDependOnLibsWithTags && rule.onlyDependOnLibsWithTags.length > 0) {
          const hasAllowed = targetTags.some((t) => rule.onlyDependOnLibsWithTags!.includes(t));
          if (!hasAllowed && targetTags.length > 0) {
            errors.push(
              `[Boundary Violation] Package "${name}" (tags: [${sourceTags.join(", ")}]) is only allowed to depend on packages with tags [${rule.onlyDependOnLibsWithTags.join(", ")}], but "${depName}" has tags [${targetTags.join(", ")}].`,
            );
          }
        }
      }
    }
  }

  // Circular dependency check
  const visited = new Set<string>();
  const recStack = new Set<string>();

  function checkCycle(current: string, path: string[]) {
    visited.add(current);
    recStack.add(current);
    path.push(current);

    const proj = projects.get(current);
    if (proj) {
      for (const dep of proj.dependencies) {
        if (!projects.has(dep)) continue;
        if (!visited.has(dep)) {
          checkCycle(dep, path);
        } else if (recStack.has(dep)) {
          errors.push(`[Circular Dependency] Cycle detected: ${[...path, dep].join(" -> ")}`);
        }
      }
    }

    path.pop();
    recStack.delete(current);
  }

  for (const name of projects.keys()) {
    if (!visited.has(name)) {
      checkCycle(name, []);
    }
  }

  return { errors, warnings };
}

async function main(): Promise<void> {
  const repoRoot = join(import.meta.dir, "..");
  const packagesDir = join(repoRoot, "packages");
  const cratesDir = join(repoRoot, "crates");
  const inventory = await loadProjects(packagesDir);
  console.log(`Loaded ${inventory.projects.size} packages in workspace.`);

  const { errors, warnings } = checkBoundaries(inventory.projects);
  errors.push(...inventory.errors);
  errors.push(...(await checkRustCrateBoundaries(cratesDir)));
  errors.push(...(await checkAgentStructuralGuardrails(repoRoot)));

  for (const warn of warnings) {
    console.warn(`\x1b[33mWARN\x1b[0m ${warn}`);
  }

  if (errors.length > 0) {
    for (const err of errors) {
      console.error(`\x1b[31mERROR\x1b[0m ${err}`);
    }
    console.error(`\nFound ${errors.length} boundary violation(s).`);
    process.exit(1);
  }

  console.log("\x1b[32m✔\x1b[0m All workspace architectural boundaries and module tags are respected!");
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("Failed to check workspace boundaries:", err);
    process.exit(1);
  });
}

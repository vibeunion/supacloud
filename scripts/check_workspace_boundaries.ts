import { readFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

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

interface WorkspaceBoundariesContract {
  readonly schema: string;
  readonly packageTagRules: BoundaryRule[];
  readonly requiredPackageTags: Record<string, string[]>;
  readonly excludedPeerDependencyEdges: ReadonlyArray<{ readonly from: string; readonly to: string }>;
  readonly rustCrateBoundaries: {
    readonly foundationalCrates: readonly string[];
    readonly daemonAndServiceCrates: readonly string[];
    readonly maxSourceFileLines: number;
    readonly legacyFfiExemptCrateDirs: readonly string[];
  };
  readonly structuralGuardrails: {
    readonly agentsMdMaxBytes: number;
    readonly angularFreeApp: {
      readonly entrypoints: readonly string[];
      readonly forbiddenImportPrefixes: readonly string[];
      readonly forbiddenImports: readonly string[];
      readonly forbiddenValueExports: readonly string[];
    };
    readonly forbiddenInterfaceFields: ReadonlyArray<{
      readonly file: string;
      readonly interfaceName: string;
      readonly fieldName: string;
    }>;
    readonly commandLedgerSeparation: {
      readonly bootstrapSqlFile: string;
      readonly bootstrapForbiddenIdentifiers: readonly string[];
      readonly appSchemaTsFile: string;
      readonly appForbiddenDdlTarget: string;
    };
    readonly zenstackIsolatedDbFiles: {
      readonly files: readonly string[];
      readonly forbiddenImportPrefixes: readonly string[];
      readonly forbiddenImports: readonly string[];
    };
    readonly requiredFileSubstrings: ReadonlyArray<{
      readonly tag: string;
      readonly file: string;
      readonly stripTsComments: boolean;
      readonly requiredSubstrings: readonly string[];
    }>;
    readonly requiredContractFiles: readonly string[];
  };
}

const CONTRACT_PATH = resolve(import.meta.dir, "../crates/contracts/contracts/workspace-boundaries.json");
const BOUNDARIES_CONTRACT: WorkspaceBoundariesContract = JSON.parse(
  readFileSync(CONTRACT_PATH, "utf8"),
) as WorkspaceBoundariesContract;

export const WORKSPACE_BOUNDARY_RULES: BoundaryRule[] = BOUNDARIES_CONTRACT.packageTagRules;

const REQUIRED_PACKAGE_TAGS: Record<string, string[]> = BOUNDARIES_CONTRACT.requiredPackageTags;
const EXCLUDED_PEER_EDGES = BOUNDARIES_CONTRACT.excludedPeerDependencyEdges;

const FOUNDATIONAL_RUST_CRATES = new Set(BOUNDARIES_CONTRACT.rustCrateBoundaries.foundationalCrates);
const DAEMON_AND_SERVICE_RUST_CRATES = new Set(BOUNDARIES_CONTRACT.rustCrateBoundaries.daemonAndServiceCrates);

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

export const AGENTS_MD_MAX_BYTES = BOUNDARIES_CONTRACT.structuralGuardrails.agentsMdMaxBytes;

const ANGULAR_FREE_APP_SPEC = BOUNDARIES_CONTRACT.structuralGuardrails.angularFreeApp;
const ZENSTACK_ISOLATED_SPEC = BOUNDARIES_CONTRACT.structuralGuardrails.zenstackIsolatedDbFiles;
const COMMAND_LEDGER_SPEC = BOUNDARIES_CONTRACT.structuralGuardrails.commandLedgerSeparation;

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
  for (const relPath of ANGULAR_FREE_APP_SPEC.entrypoints) {
    const fullPath = join(repoRoot, relPath);
    if (!(await fileExists(fullPath))) continue;
    const source = await readFile(fullPath, "utf8");
    const specifiers = extractModuleSpecifiers(source);
    for (const spec of specifiers) {
      const forbiddenPrefix = ANGULAR_FREE_APP_SPEC.forbiddenImportPrefixes.some((p) => spec.startsWith(p));
      const forbiddenExact = ANGULAR_FREE_APP_SPEC.forbiddenImports.includes(spec);
      if (forbiddenPrefix || forbiddenExact) {
        errors.push(
          `[App Entrypoint Boundary] "${relPath}" imports "${spec}". Keep @supacloud/app, @supacloud/app/core, and @supacloud/app/http free of @angular/core and node:async_hooks; put Angular injector adapters in "packages/app/src/runtime.ts" (@supacloud/app/runtime) instead.`,
        );
      }
    }
    const exportedNames = extractNamedExports(source);
    for (const forbidden of ANGULAR_FREE_APP_SPEC.forbiddenValueExports) {
      if (exportedNames.has(forbidden)) {
        errors.push(
          `[App Entrypoint Boundary] "${relPath}" exports "${forbidden}". Export inject-based runtime APIs (${ANGULAR_FREE_APP_SPEC.forbiddenValueExports.join(", ")}) only from "packages/app/src/runtime.ts" (@supacloud/app/runtime).`,
        );
      }
    }
  }

  // 2. createApplication options must never expose an `injector` field
  for (const fieldRule of BOUNDARIES_CONTRACT.structuralGuardrails.forbiddenInterfaceFields) {
    const fullPath = join(repoRoot, fieldRule.file);
    if (!(await fileExists(fullPath))) continue;
    const body = extractInterfaceBody(await readFile(fullPath, "utf8"), fieldRule.interfaceName);
    const fieldRe = new RegExp(`(?:^|[;\\n])\\s*(?:readonly\\s+)?${fieldRule.fieldName}\\s*[?:]`, "m");
    if (body && fieldRe.test(body)) {
      errors.push(
        `[Static DI Freeze] "${fieldRule.file}" (${fieldRule.interfaceName}) declares an "${fieldRule.fieldName}" option. Do not expose runtime Angular injectors on createApplication; wire providers statically through @Module and compileApplication() in @supacloud/compiler.`,
      );
    }
  }

  // 3. Two command ledgers stay separate (tenant bootstrap vs application execution ledger)
  const bootstrapSqlPath = join(repoRoot, COMMAND_LEDGER_SPEC.bootstrapSqlFile);
  if (await fileExists(bootstrapSqlPath)) {
    const sql = stripJsAndSqlComments(await readFile(bootstrapSqlPath, "utf8"), "sql").toLowerCase();
    for (const ident of COMMAND_LEDGER_SPEC.bootstrapForbiddenIdentifiers) {
      if (new RegExp(`\\b${ident.toLowerCase()}\\b`, "i").test(sql)) {
        errors.push(
          `[Command Ledger Boundary] "${COMMAND_LEDGER_SPEC.bootstrapSqlFile}" references application ledger tables (${COMMAND_LEDGER_SPEC.bootstrapForbiddenIdentifiers.join(" / ")}). Keep tenant bootstrap "${COMMAND_LEDGER_SPEC.appForbiddenDdlTarget}" separate from application tables owned by "${COMMAND_LEDGER_SPEC.appSchemaTsFile}".`,
        );
        break;
      }
    }
  }

  const appLedgerPath = join(repoRoot, COMMAND_LEDGER_SPEC.appSchemaTsFile);
  if (await fileExists(appLedgerPath)) {
    const tsSource = stripJsAndSqlComments(await readFile(appLedgerPath, "utf8"), "ts");
    const escapedTarget = COMMAND_LEDGER_SPEC.appForbiddenDdlTarget.replaceAll(".", "\\.");
    if (new RegExp(`\\b(?:CREATE|ALTER|DROP)\\s+TABLE\\s+(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?${escapedTarget}\\b`, "i").test(tsSource)) {
      errors.push(
        `[Command Ledger Boundary] "${COMMAND_LEDGER_SPEC.appSchemaTsFile}" mutates tenant bootstrap table "${COMMAND_LEDGER_SPEC.appForbiddenDdlTarget}". Keep application "supacloud_commands.execution_receipts" / "execution_audit" separate from control-plane SQL in "${COMMAND_LEDGER_SPEC.bootstrapSqlFile}".`,
      );
    }
  }

  // 4. @supacloud/db catalog / RLS / lint files stay free of ZenStack & Kysely
  for (const relPath of ZENSTACK_ISOLATED_SPEC.files) {
    const fullPath = join(repoRoot, relPath);
    if (!(await fileExists(fullPath))) continue;
    const specifiers = extractModuleSpecifiers(await readFile(fullPath, "utf8"));
    for (const spec of specifiers) {
      const bannedPrefix = ZENSTACK_ISOLATED_SPEC.forbiddenImportPrefixes.some((p) => spec.startsWith(p));
      const bannedExact = ZENSTACK_ISOLATED_SPEC.forbiddenImports.includes(spec);
      if (bannedPrefix || bannedExact) {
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
  for (const reqRule of BOUNDARIES_CONTRACT.structuralGuardrails.requiredFileSubstrings) {
    const full = join(repoRoot, reqRule.file);
    if (!(await fileExists(full))) continue;
    const raw = await readFile(full, "utf8");
    const text = reqRule.stripTsComments ? stripJsAndSqlComments(raw, "ts") : raw;
    for (const needle of reqRule.requiredSubstrings) {
      if (!text.includes(needle)) {
        errors.push(
          `[${reqRule.tag}] "${reqRule.file}" is missing required guardrail token "${needle}".`,
        );
      }
    }
  }

  const contractsDir = join(repoRoot, "crates/contracts/contracts");
  if (await pathExists(contractsDir)) {
    for (const vectorFile of BOUNDARIES_CONTRACT.structuralGuardrails.requiredContractFiles) {
      if (!(await fileExists(join(repoRoot, vectorFile)))) {
        errors.push(
          `[Cross-Language Contract Parity] Missing required Rust/TS contract file "${vectorFile}".`,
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
    ])].filter((depName) => {
      if (depName in (pkgJson.peerDependencies ?? {}) && optionalPeers.includes(depName)) return false;
      // The required adapter is implemented on top of the core database
      // package. Keep the peer contract while excluding its false cycle from
      // the workspace boundary graph.
      return !EXCLUDED_PEER_EDGES.some((edge) => edge.from === pkgJson.name && edge.to === depName);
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

interface CargoTomlSection {
  readonly package?: { readonly name?: unknown };
  readonly dependencies?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

function isTomlRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cargoDependencyNames(table: unknown): string[] {
  if (!isTomlRecord(table)) return [];
  const names: string[] = [];
  for (const [key, value] of Object.entries(table)) {
    names.push(isTomlRecord(value) && typeof value["package"] === "string" ? value["package"] : key);
  }
  return names;
}

function cargoDependencyTables(doc: CargoTomlSection): Record<string, unknown>[] {
  const tables: Record<string, unknown>[] = [];
  for (const key of ["dependencies", "dev-dependencies", "build-dependencies"]) {
    const table = doc[key];
    if (isTomlRecord(table)) tables.push(table);
  }
  const targets = doc["target"];
  if (isTomlRecord(targets)) {
    for (const target of Object.values(targets)) {
      if (!isTomlRecord(target)) continue;
      for (const key of ["dependencies", "dev-dependencies", "build-dependencies"]) {
        const table = target[key];
        if (isTomlRecord(table)) tables.push(table);
      }
    }
  }
  return tables;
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
    const doc = Bun.TOML.parse(raw) as CargoTomlSection;
    const crateName = doc.package?.name;
    if (typeof crateName !== "string" || !FOUNDATIONAL_RUST_CRATES.has(crateName)) continue;

    for (const table of cargoDependencyTables(doc)) {
      for (const depCrate of cargoDependencyNames(table)) {
        if (DAEMON_AND_SERVICE_RUST_CRATES.has(depCrate)) {
          errors.push(
            `[Rust Boundary Violation] Foundational crate "${crateName}" must not depend upward on service/daemon crate "${depCrate}".`,
          );
        }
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

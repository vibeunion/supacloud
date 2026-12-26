/// <reference path="./db-zenstack-peer.d.ts" />
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import * as ts from "typescript/ast";
import { API } from "typescript/async";
import { forEachChild, withSourceFile } from "./typescript-source";
import {
  migrationFunctionIdentities,
  parseRpcGovernanceHeader,
  renderRpcSourceTypes,
  renderRpcValidatorsModule,
  rpcContractToFunctionDecl,
  rpcSourceContract,
  rpcSqlTypeToTs,
  type RpcColumnContract,
  type RpcGovernanceMeta,
  type RpcParameter,
  type RpcSourceContract,
} from "./rpc-source-contracts";
export {
  migrationFunctionIdentities,
  parseRpcGovernanceHeader,
  renderRpcSourceTypes,
  renderRpcValidatorsModule,
  rpcContractToFunctionDecl,
  rpcSourceContract,
  rpcSqlTypeToTs,
  type RpcColumnContract,
  type RpcGovernanceMeta,
  type RpcParameter,
  type RpcSourceContract,
} from "./rpc-source-contracts";
import {
  combinePolicyRls,
  diffPolicyRlsMigrationsAst,
  emitPolicyRls,
  PolicyRlsError,
  policyRlsDivergence,
  type ColumnDenyPrivilege,
  type EmitPolicyRlsOptions,
  type EmittedPolicyRls,
  type PolicyRlsMigrationDiff,
  type PolicySqlCommand,
  type ProjectedColumnDeny,
  type ProjectedPolicySpec,
} from "./policy-rls";
export {
  combinePolicyRls,
  diffPolicyRlsMigrationsAst,
  emitPolicyRls,
  PolicyRlsError,
  policyRlsDivergence,
  type ColumnDenyPrivilege,
  type EmitPolicyRlsOptions,
  type EmittedPolicyRls,
  type PolicyRlsMigrationDiff,
  type PolicySqlCommand,
  type ProjectedColumnDeny,
  type ProjectedPolicySpec,
} from "./policy-rls";

export interface DatabaseSourcesPolicyRlsConfig {
  readonly roles?: readonly string[];
  readonly forceRls?: boolean;
  readonly grants?: boolean;
}

export interface DatabaseSourcesConfig {
  version: 1;
  schema: string[];
  functions: string;
  /** Optional companion per-table declarative SQL policy directory (e.g. `db/policies`). */
  policies?: string;
  migrations: string;
  contracts: string;
  audit: string;
  consumers: string[];
  auditConsumers: string[];
  trustedHosts: string[];
  role: string;
  /**
   * `deferred` is an explicit exception: relation predicates or reviewed SQL
   * are not claimed to be the model row-policy projection. An options object
   * configures multi-role (`anon` + `authenticated`), `forceRls`, or `grants`.
   */
  policyRls?: "deferred" | DatabaseSourcesPolicyRlsConfig;
}
export interface SourceFinding { file: string; code: string; message: string; line?: number }
export interface DatabaseSourcesReport {
  version: 1;
  scope: "local-source-contracts";
  ok: boolean;
  findings: SourceFinding[];
  written: string[];
  steps: string[];
}
interface Input { path: string; sha256: string }
const CONFIG = "database.sources.json";
const GENERATOR = "supacloud-db/source-contracts/v1";
const skip = new Set(["node_modules", ".git", ".worktrees", ".wt", "dist", "coverage", ".next", ".svelte-kit"]);
const steps = [
  "Keep the existing append-only migration directory and deployment ledger.",
  "Review ZModel declarations and per-function SQL against a local migration replay.",
  "Add database.sources.json; replace ordinary audit dump consumers.",
  "Run supacloud-db generate, review contracts, then add supacloud-db check to default checks.",
  "Verify PostgreSQL definitions, ACL, RLS and behavior separately before deployment.",
  "Keep emitted authenticated row-policy RLS in the migration ledger, or set policyRls to deferred when the model is not that projection.",
];
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const slash = (value: string) => value.replaceAll("\\", "/");
const within = (file: string, directory: string) => file === directory || file.startsWith(`${directory}/`);
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function pathValue(value: unknown): string {
  if (typeof value !== "string" || !value || isAbsolute(value) || value.includes("\\")
    || value.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("Expected a normalized project-relative path");
  }
  return value;
}
function paths(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("Expected a path list");
  const result = value.map(pathValue);
  if (new Set(result).size !== result.length) throw new Error("Duplicate path");
  return result;
}
function parsePolicyRlsConfig(raw: unknown): DatabaseSourcesConfig["policyRls"] {
  if (raw === undefined) return undefined;
  if (raw === "deferred") return "deferred";
  if (!record(raw) || Object.keys(raw).some(k => !["roles", "forceRls", "grants"].includes(k))) {
    throw new Error("policyRls must be 'deferred' or an options object { roles?, forceRls?, grants? }");
  }
  let roles: string[] | undefined;
  if (raw["roles"] !== undefined) {
    if (!Array.isArray(raw["roles"]) || raw["roles"].length === 0 || raw["roles"].some(r => typeof r !== "string" || !/^[a-z_][a-z0-9_]*$/.test(r))) {
      throw new Error("policyRls.roles must be a non-empty array of lowercase role identifiers");
    }
    roles = raw["roles"] as string[];
  }
  if (raw["forceRls"] !== undefined && typeof raw["forceRls"] !== "boolean") throw new Error("policyRls.forceRls must be boolean");
  if (raw["grants"] !== undefined && typeof raw["grants"] !== "boolean") throw new Error("policyRls.grants must be boolean");
  return {
    ...(roles !== undefined ? { roles } : {}),
    ...(typeof raw["forceRls"] === "boolean" ? { forceRls: raw["forceRls"] } : {}),
    ...(typeof raw["grants"] === "boolean" ? { grants: raw["grants"] } : {}),
  };
}

export function parseDatabaseSourcesConfig(value: unknown): DatabaseSourcesConfig {
  if (!record(value) || value["version"] !== 1 || Object.keys(value).some(key =>
    !["version", "schema", "functions", "policies", "migrations", "contracts", "audit", "consumers", "auditConsumers", "trustedHosts", "role", "policyRls"].includes(key))) {
    throw new Error("Invalid database.sources.json");
  }
  const schema = paths(value["schema"]), consumers = paths(value["consumers"]), auditConsumers = paths(value["auditConsumers"]);
  if (!schema.length || !consumers.length || schema.some(file => !file.endsWith(".ts") && !file.endsWith(".zmodel"))) throw new Error("Select ZModel or generated TypeScript schemas and consumer roots");
  if (typeof value["role"] !== "string" || !/^[a-z_][a-z0-9_]*$/.test(value["role"])) throw new Error("Select an explicit database role");
  const parsedPolicyRls = parsePolicyRlsConfig(value["policyRls"]);
  const policiesDir = value["policies"] !== undefined ? pathValue(value["policies"]) : undefined;
  const config: DatabaseSourcesConfig = {
    version: 1, schema, consumers, auditConsumers, role: value["role"],
    ...(parsedPolicyRls !== undefined ? { policyRls: parsedPolicyRls } : {}),
    ...(policiesDir !== undefined ? { policies: policiesDir } : {}),
    trustedHosts: paths(value["trustedHosts"] ?? ["src/host"]),
    functions: pathValue(value["functions"]), migrations: pathValue(value["migrations"]),
    contracts: pathValue(value["contracts"]), audit: pathValue(value["audit"]),
  };
  if (config.trustedHosts.some(path => !path.startsWith("src/") || path === "src")) throw new Error("Trusted hosts must be explicit paths inside src/");
  const areas = [...schema, config.functions, ...(config.policies ? [config.policies] : []), config.migrations, config.contracts, config.audit];
  for (const [index, area] of areas.entries()) {
    if (areas.some((other, otherIndex) => index !== otherIndex && (within(area, other) || within(other, area)))) {
      throw new Error("Schema, function, policy, migration, contract and audit paths must be separate");
    }
  }
  for (const consumer of consumers) {
    if ([config.contracts, config.audit, config.migrations, config.functions, ...(config.policies ? [config.policies] : [])].some(area => within(consumer, area) || within(area, consumer))) {
      throw new Error("Consumer roots must be separate from database artifacts");
    }
  }
  if (auditConsumers.some(file => !consumers.some(directory => within(file, directory))
    || !file.startsWith("scripts/") || !/\.[cm]?[jt]s$/.test(file))) {
    throw new Error("Audit-only exceptions must name explicit files under scripts/");
  }
  return config;
}

async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) {
    if (record(error) && error["code"] === "ENOENT") return false;
    throw error;
  }
}
async function safePath(root: string, file: string): Promise<string> {
  pathValue(file);
  let current = root;
  for (const part of file.split("/")) {
    current = join(current, part);
    if (await exists(current) && (await lstat(current)).isSymbolicLink()) throw new Error(`Symlink path is not allowed: ${file}`);
  }
  return current;
}
async function filesUnder(root: string, directory: string, excluded: readonly string[] = []): Promise<string[]> {
  if (excluded.some(area => within(directory, area))) return [];
  const base = directory ? await safePath(root, directory) : root;
  if (!(await exists(base))) return [];
  const stat = await lstat(base);
  if (stat.isFile()) return [directory];
  const found: string[] = [];
  for (const entry of (await readdir(base, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (skip.has(entry.name) || entry.name.startsWith(".env")) continue;
    const file = directory ? `${directory}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`Symlink source is not allowed: ${file}`);
    if (entry.isDirectory()) found.push(...await filesUnder(root, file, excluded));
    else if (entry.isFile()) found.push(file);
  }
  return found;
}

/** Evaluate only bounded static path expressions. Never execute consumer code. */
function staticPaths(source: ts.SourceFile): Array<{ value: string; line: number }> {
  const bindings = new Map<string, ts.Expression>();
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      bindings.set(node.name.text, node.initializer);
    }
    forEachChild(node, collect);
  };
  collect(source);
  const evaluate = (node: ts.Node, depth = 0): string | undefined => {
    if (depth > 12) return;
    if (ts.isStringLiteralLikeNode(node)) return node.text;
    if (ts.isIdentifier(node)) {
      const binding = bindings.get(node.text);
      return binding ? evaluate(binding, depth + 1) : undefined;
    }
    if (ts.isParenthesizedExpression(node)) return evaluate(node.expression, depth + 1);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = evaluate(node.left, depth + 1), right = evaluate(node.right, depth + 1);
      return left === undefined || right === undefined ? undefined : left + right;
    }
    if (ts.isTemplateExpression(node)) {
      let value = node.head.text;
      for (const span of node.templateSpans) {
        const part = evaluate(span.expression, depth + 1);
        if (part === undefined) return;
        value += part + span.literal.text;
      }
      return value;
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const name = ts.isIdentifier(node.expression) ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : "";
      if (name === "URL") return node.arguments?.[0] ? evaluate(node.arguments[0], depth + 1) : undefined;
      if (name === "join" || name === "resolve") {
        const parts = (node.arguments ?? []).map(argument => evaluate(argument, depth + 1));
        if (parts.every((part): part is string => part !== undefined)) return parts.join("/");
      }
    }
    return;
  };
  const references: Array<{ value: string; line: number }> = [];
  const visit = (node: ts.Node) => {
    const value = evaluate(node);
    if (value !== undefined) references.push({ value, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
    forEachChild(node, visit);
  };
  visit(source);
  return references;
}

async function boundaryFindings(
  root: string, config?: DatabaseSourcesConfig, schemaInputs: readonly string[] = [],
): Promise<SourceFinding[]> {
  const all = await filesUnder(root, "", config ? [config.audit, config.contracts, config.migrations] : ["output"]);
  const dumps = new Set<string>();
  for (const file of all.filter(file => file.endsWith(".sql"))) {
    if (config && within(file, config.migrations)) continue;
    const handle = await open(await safePath(root, file), "r");
    let source: string;
    try {
      const buffer = Buffer.alloc(2048);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      source = buffer.subarray(0, bytesRead).toString("utf8");
    } finally { await handle.close(); }
    if (source.includes("-- PostgreSQL database dump") || /(?:^|\/)bootstrap\/schema\.sql$/.test(file)) dumps.add(file);
  }
  const consumers = all.filter(file => /\.[cm]?[jt]sx?$/.test(file)
    && (config ? schemaInputs.includes(file) || config.consumers.some(directory => within(file, directory))
      : !within(file, "output") && !within(file, "generated")));
  const findings: SourceFinding[] = [];
  await using api = new API({ cwd: root });
  let configDirectory = root;
  let configFile: string | undefined;
  for (;;) {
    const candidate = join(configDirectory, "tsconfig.json");
    if (await exists(candidate)) { configFile = candidate; break; }
    const parent = dirname(configDirectory);
    if (parent === configDirectory) break;
    configDirectory = parent;
  }
  const compilerOptions = configFile ? (await api.parseConfigFile(configFile)).options : {};
  await using resolver = await api.createModuleResolver(compilerOptions);
  for (const file of consumers) {
    if (config?.auditConsumers.includes(file)) continue;
    await withSourceFile(file, await readFile(await safePath(root, file), "utf8"), async source => {
    if (file.startsWith("src/") && !config?.trustedHosts.some(host => within(file, host)) && !/\.(test|spec)\.[cm]?tsx?$/.test(file)) {
      const checkBoundary = async (node: ts.Node): Promise<void> => {
        const module = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) ? node.moduleSpecifier
          : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
            || ts.isIdentifier(node.expression) && node.expression.text === "require") ? node.arguments[0] : undefined;
        const typeOnly = ts.isImportDeclaration(node) && (node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
          || node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
          && !node.importClause.name && node.importClause.namedBindings.elements.every(item => item.isTypeOnly))
          || ts.isExportDeclaration(node) && node.isTypeOnly;
        if (module && ts.isStringLiteral(module) && !typeOnly) {
          const name = module.text;
          const resolved = (await resolver.resolveModuleName(name, resolve(root, dirname(file)))).resolvedModule;
          const local = slash(relative(root, resolved?.resolvedFileName ?? resolve(root, dirname(file), name)));
          if (/^(?:@zenstackhq\/|kysely(?:$|\/)|bun(?:$|:)|(?:pg|postgres)(?:$|\/)|@prisma\/client(?:$|\/)|@supacloud\/db(?:$|\/))/.test(name)
            || config?.trustedHosts.some(host => within(local, host) || within(`${local}.ts`, host))) {
            findings.push({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
              code: "model-boundary", message: "Database construction and host imports belong in src/host; inject policy model capabilities into business code." });
          }
        }
        const children: ts.Node[] = [];
        forEachChild(node, child => { children.push(child); });
        for (const child of children) await checkBoundary(child);
      };
      await checkBoundary(source);
    }
    const reported = new Set<number>();
    for (const reference of staticPaths(source)) {
      const candidates = [slash(relative(root, resolve(root, reference.value))),
        slash(relative(root, resolve(root, dirname(file), reference.value)))];
      if (candidates.some(candidate => dumps.has(candidate)
        || (config && (within(candidate, config.audit) || config.auditConsumers.some(script =>
          candidate === script || candidate === script.replace(/\.[cm]?[jt]s$/, "")))))
        || /(?:^|\/)bootstrap\/schema\.sql$/.test(reference.value)) {
        if (reported.has(reference.line)) continue;
        reported.add(reference.line);
        findings.push({ file, line: reference.line, code: "audit-input", message: "Ordinary source references an audit dump or audit-only script; use maintained sources or migration replay." });
      }
    }
    });
  }
  return findings;
}

function migrationInputs(value: unknown): Input[] {
  if (!record(value) || value["generator"] !== GENERATOR || !Array.isArray(value["migrations"])) throw new Error("Invalid previous contract manifest");
  return value["migrations"].map(item => {
    if (!record(item) || typeof item["sha256"] !== "string" || !/^[a-f0-9]{64}$/.test(item["sha256"])) throw new Error("Invalid migration baseline");
    return { path: pathValue(item["path"]), sha256: item["sha256"] };
  });
}

export async function databaseSources(
  projectRoot: string, action: "assess" | "check" | "generate" = "check",
): Promise<DatabaseSourcesReport> {
  const root = resolve(projectRoot);
  const report: DatabaseSourcesReport = { version: 1, scope: "local-source-contracts", ok: false, findings: [], written: [], steps };
  try {
    if ((await lstat(root)).isSymbolicLink()) throw new Error("Project root must not be a symlink");
    const configPath = await safePath(root, CONFIG);
    const config = await exists(configPath)
      ? parseDatabaseSourcesConfig(JSON.parse(await readFile(configPath, "utf8"))) : undefined;
    if (!config) {
      report.findings.push(...await boundaryFindings(root));
      report.findings.push({ file: CONFIG, code: "adoption-required", message: "No database source configuration; review the adoption steps before generating contracts." });
      return report;
    }
    for (const directory of [config.functions, config.migrations, ...config.consumers]) {
      if (!(await exists(await safePath(root, directory)))) throw new Error(`Missing source directory: ${directory}`);
    }
    for (const model of config.schema.filter(file => file.endsWith(".zmodel"))) {
      try {
        const { compileModel } = await import("@supacloud/db-zenstack/model");
        await compileModel(await safePath(root, model), await safePath(root, slash(join(dirname(model), "generated"))), true);
      } catch (error) {
        // Keep going so a stale model artifact cannot hide a row-policy/RLS mismatch.
        report.findings.push({
          file: model, code: "invalid-source-project",
          message: error instanceof Error ? error.message : "Model contracts are stale",
        });
      }
    }
    const inputs = new Map<string, string>();
    const input = async (file: string) => {
      const text = await readFile(await safePath(root, file), "utf8");
      inputs.set(file, hash(text));
      return text;
    };
    await input(CONFIG);
    for (const file of config.schema) {
      await input(file);
      // Follow local schema imports so splitting tables does not weaken freshness.
      const visitImports = async (path: string) => {
        const imports: string[] = [];
        const visit = (node: ts.Node) => {
          if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
            && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
            && node.moduleSpecifier.text.startsWith(".")) imports.push(node.moduleSpecifier.text);
          forEachChild(node, visit);
        };
        if (path.endsWith(".zmodel")) {
          for (const match of (await input(path)).matchAll(/\bimport\s+["'](\.[^"']+)["']/g)) imports.push(match[1]!);
        } else await withSourceFile(path, await input(path), tree => visit(tree));
        for (const specifier of imports) {
          const base = slash(relative(root, resolve(root, dirname(path), specifier)));
          const candidates = path.endsWith(".zmodel") ? [base, `${base}.zmodel`] : [base, base.replace(/\.js$/, ".ts"), `${base}.ts`, `${base}/index.ts`];
          let target: string | undefined;
          for (const candidate of candidates) {
            const full = await safePath(root, candidate);
            if (await exists(full) && (await lstat(full)).isFile()) { target = candidate; break; }
          }
          if (!target) throw new Error(`Unresolved local schema import: ${path} -> ${specifier}`);
          if ([config.audit, config.contracts, config.migrations, config.functions].some(area => within(target, area))) {
            throw new Error(`Schema imports a non-structure artifact: ${target}`);
          }
          if (!inputs.has(target)) await visitImports(target);
        }
      };
      await visitImports(file);
    }
    report.findings.push(...await boundaryFindings(root, config, [...inputs.keys()]));
    const migrations: Input[] = [];
    const migrationSql: string[] = [];
    for (const file of (await filesUnder(root, config.migrations)).filter(file => file.endsWith(".sql")).sort()) {
      const text = await input(file);
      migrations.push({ path: file, sha256: hash(text) });
      migrationSql.push(text);
    }
    const contracts: RpcSourceContract[] = [];
    for (const file of (await filesUnder(root, config.functions)).filter(file => file.endsWith(".sql")).sort()) {
      try { contracts.push(await rpcSourceContract(await input(file), config.role)); }
      catch (error) { report.findings.push({ file, code: "function-contract", message: error instanceof Error ? error.message : "Invalid function source" }); }
    }
    if (new Set(contracts.map(item => item.identity)).size !== contracts.length) throw new Error("Duplicate function signature ownership");
    const owned = new Set(contracts.map(item => item.identity));
    for (const identity of await migrationFunctionIdentities(migrationSql)) {
      if (!owned.has(identity)) report.findings.push({
        file: config.functions, code: "unowned-function",
        message: `Explicit migration function lacks a maintained source: ${identity}`,
      });
    }
    contracts.sort((a, b) => a.identity.localeCompare(b.identity));
    const customPoliciesSql: Record<string, string> = {};
    const policiesRelDir = config.policies ?? "db/policies";
    if (config.policies !== undefined || await exists(join(root, policiesRelDir))) {
      for (const file of (await filesUnder(root, policiesRelDir)).filter(f => f.endsWith(".sql")).sort()) {
        const text = await input(file);
        const base = file.slice(policiesRelDir.length + 1, -4);
        const tableKey = base.includes(".") ? base : `public.${base}`;
        customPoliciesSql[tableKey] = text;
      }
    }
    const rlsOpts: EmitPolicyRlsOptions = {
      ...(typeof config.policyRls === "object" && config.policyRls !== null ? config.policyRls : {}),
      ...(Object.keys(customPoliciesSql).length > 0 ? { customPoliciesSql } : {}),
      requireCustomSql: config.policies !== undefined,
    };
    let policyRls: EmittedPolicyRls | undefined;
    if (config.policyRls !== "deferred") {
      const emitted: EmittedPolicyRls[] = [];
      for (const file of config.schema.filter(item => item.endsWith(".zmodel"))) {
        try { emitted.push(emitPolicyRls(await readFile(await safePath(root, file), "utf8"), rlsOpts)); }
        catch (error) {
          if (!(error instanceof PolicyRlsError)) throw error;
          report.findings.push({ file, code: error.code, message: error.message });
        }
      }
      if (emitted.length && !report.findings.some(item => item.code === "policy-rls-unsupported")) {
        policyRls = combinePolicyRls(emitted);
        const missing = policyRlsDivergence(policyRls, migrationSql);
        if (missing.length) {
          const sample = missing[0] ?? "";
          report.findings.push({
            file: config.schema.find(item => item.endsWith(".zmodel")) ?? config.migrations,
            code: "policy-rls-mismatch",
            message: `Model row policy RLS is missing from the migration ledger (${missing.length}): ${sample.slice(0, 180)}`,
          });
          policyRls = undefined;
        }
      }
    }
    const catalog = JSON.stringify({ version: 1, scope: report.scope, role: config.role, functions: contracts }, null, 2) + "\n";
    const types = renderRpcSourceTypes(contracts);
    const generated = new Map([["rpc-catalog.json", catalog], ["rpc-types.ts", types]]);
    if (policyRls?.statements.length) generated.set("policy-rls.sql", policyRls.sql);
    const manifest = JSON.stringify({
      generator: GENERATOR, inputs: Object.fromEntries([...inputs].sort(([a], [b]) => a.localeCompare(b))),
      migrations, outputs: Object.fromEntries([...generated].map(([name, content]) => [name, hash(content)])),
    }, null, 2) + "\n";
    const manifestPath = await safePath(root, `${config.contracts}/manifest.json`);
    if (await exists(manifestPath)) {
      const previous = migrationInputs(JSON.parse(await readFile(manifestPath, "utf8")));
      if (previous.some((old, index) => old.path !== migrations[index]?.path || old.sha256 !== migrations[index]?.sha256)) {
        report.findings.push({ file: config.migrations, code: "migration-rewritten", message: "Previously recorded migrations were removed, reordered or rewritten. Restore history; do not regenerate the baseline." });
      }
    }
    generated.set("manifest.json", manifest);
    for (const name of generated.keys()) await safePath(root, `${config.contracts}/${name}`);
    if (action === "generate" && !report.findings.length) {
      await mkdir(await safePath(root, config.contracts), { recursive: true });
      for (const [name, content] of generated) {
        const file = `${config.contracts}/${name}`, target = await safePath(root, file);
        if (!await exists(target) || await readFile(target, "utf8") !== content) {
          await writeFile(target, content);
          report.written.push(file);
        }
      }
    } else {
      for (const [name, content] of generated) {
        const file = `${config.contracts}/${name}`, target = await safePath(root, file);
        if (!await exists(target) || await readFile(target, "utf8") !== content) {
          report.findings.push({ file, code: "stale-contract", message: "Missing or stale generated contract; explicitly generate, review and commit." });
        }
      }
    }
    report.ok = report.findings.length === 0;
  } catch (error) {
    report.findings.push({ file: CONFIG, code: "invalid-source-project", message: error instanceof Error ? error.message : "Invalid source project" });
  }
  return report;
}

export interface EmitDatabaseSourceRlsResult {
  readonly ok: boolean;
  readonly hasChanges: boolean;
  readonly fullSql: string;
  readonly diffSql: string;
  readonly addedPolicies: readonly string[];
  readonly updatedPolicies: readonly string[];
  readonly removedPolicies: readonly string[];
  readonly reviewWarnings: readonly string[];
  readonly writtenMigration?: string;
}

/**
 * Projects ZModel + companion `db/policies/*.sql` files and computes an AST-backed
 * incremental forward migration against `migrations/*.sql` without deadlocking on
 * `policy-rls-mismatch`.
 */
export async function emitDatabaseSourceRls(
  projectRoot: string,
  options?: { writeMigration?: boolean; outFile?: string },
): Promise<EmitDatabaseSourceRlsResult> {
  const root = resolve(projectRoot);
  const configPath = await safePath(root, CONFIG);
  const config = parseDatabaseSourcesConfig(JSON.parse(await readFile(configPath, "utf8")));
  const customPoliciesSql: Record<string, string> = {};
  const policiesRelDir = config.policies ?? "db/policies";
  if (config.policies !== undefined || await exists(join(root, policiesRelDir))) {
    for (const file of (await filesUnder(root, policiesRelDir)).filter(f => f.endsWith(".sql")).sort()) {
      const text = await readFile(await safePath(root, file), "utf8");
      const base = file.slice(policiesRelDir.length + 1, -4);
      const tableKey = base.includes(".") ? base : `public.${base}`;
      customPoliciesSql[tableKey] = text;
    }
  }
  const rlsOpts: EmitPolicyRlsOptions = {
    ...(typeof config.policyRls === "object" && config.policyRls !== null ? config.policyRls : {}),
    ...(Object.keys(customPoliciesSql).length > 0 ? { customPoliciesSql } : {}),
    requireCustomSql: config.policies !== undefined,
  };
  const zmodelFiles = config.schema.filter(item => item.endsWith(".zmodel"));
  if (zmodelFiles.length === 0) {
    throw new Error("No .zmodel schema configured in database.sources.json");
  }
  const emittedParts: EmittedPolicyRls[] = [];
  for (const file of zmodelFiles) {
    emittedParts.push(emitPolicyRls(await readFile(await safePath(root, file), "utf8"), rlsOpts));
  }
  const combined = combinePolicyRls(emittedParts);
  const migrationFiles = (await filesUnder(root, config.migrations)).filter(f => f.endsWith(".sql")).sort();
  const migrationSql = await Promise.all(migrationFiles.map(async f => readFile(await safePath(root, f), "utf8")));
  const diff = await diffPolicyRlsMigrationsAst(combined, migrationSql);
  let writtenMigration: string | undefined;
  if (options?.writeMigration && diff.hasChanges && diff.sql) {
    const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
    const relOut = options.outFile ?? `${config.migrations}/${ts}_policy_rls_sync.sql`;
    const absOut = await safePath(root, relOut);
    await mkdir(dirname(absOut), { recursive: true });
    await writeFile(absOut, `-- Forward RLS policy sync projected from ZModel\n${diff.sql}`, "utf8");
    writtenMigration = relOut;
  }
  return {
    ok: true,
    hasChanges: diff.hasChanges,
    fullSql: combined.sql,
    diffSql: diff.sql,
    addedPolicies: diff.addedPolicies,
    updatedPolicies: diff.updatedPolicies,
    removedPolicies: diff.removedPolicies,
    reviewWarnings: diff.reviewWarnings,
    ...(writtenMigration !== undefined ? { writtenMigration } : {}),
  };
}

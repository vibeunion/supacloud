import { basename, posix } from "node:path";
import type { DataCatalogDocument } from "./data-catalog";
import { collectModuleConsumers, type ModuleFabricAccessEdge } from "./di-resolution";
import { featureTransitionForRoute } from "./feature";
import type {
  ApplicationGraph,
  Diagnostic,
  GovernanceProfileName,
  NamingConventionsConfig,
} from "./types";
import { joinRoutePaths } from "./util";

export type ArchitectureRule =
  | {
      readonly id: string;
      readonly kind: "forbid-import";
      readonly fromModules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly forbidPattern: string;
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "require-command-governance";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly requirePermission?: boolean;
      readonly requireAudit?: boolean;
      readonly requireIdempotency?: boolean;
      readonly requireAspects?: readonly string[];
      readonly severity?: "error" | "warn";
    }
  | {
      readonly id: string;
      readonly kind: "forbid-controller-write-sql";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-shared-business-io";
      readonly sharedPaths?: readonly string[];
      readonly forbidPatterns?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-unowned-src-files";
      readonly allowPaths?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-client-write-bypass";
      readonly clientPaths?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-cross-feature-table-write";
      readonly tableOwnership?: Readonly<Record<string, string>>;
      readonly allowModules?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-cross-feature-deep-import";
      readonly allowModules?: readonly string[];
      readonly allowPublicFiles?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "forbid-unguarded-mutation-route";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly allowModules?: readonly string[];
      readonly allowPaths?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "module-dependency";
      readonly fromModules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly onlyDependOnModules?: readonly string[];
      readonly forbidDependOnModules?: readonly string[];
      readonly onlyDependOnModulesWithTags?: readonly string[];
      readonly forbidDependOnModulesWithTags?: readonly string[];
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "require-naming-convention";
      readonly modules?: readonly string[];
      readonly matchTags?: readonly string[];
      readonly namingConventions: NamingConventionsConfig;
      readonly severity?: "error" | "warn";
      readonly message?: string;
    };

export interface EnvVarRule {
  readonly required?: boolean;
  readonly secret?: boolean;
  readonly pattern?: string;
  readonly enum?: readonly string[];
  readonly description?: string;
}

export type EnvSchemaConfig = Record<string, EnvVarRule>;

export interface SourceTextFile {
  readonly file: string;
  readonly content: string;
}

/**
 * Metalama-inspired compile-time architecture rules enforcing layer isolation,
 * mandatory Command governance, and controller/SQL write boundaries.
 */
export function lintArchitectureRules(input: {
  readonly graph: ApplicationGraph;
  readonly rules: readonly ArchitectureRule[];
  readonly sourceFiles?: readonly SourceTextFile[];
  readonly catalog?: DataCatalogDocument;
}): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const sourceByFile = new Map<string, string>();
  for (const item of input.sourceFiles ?? []) {
    sourceByFile.set(item.file.replaceAll("\\", "/"), item.content);
  }

  for (const rule of input.rules) {
    const severity = rule.severity ?? "error";

    if (rule.kind === "forbid-import") {
      const targetRegex = new RegExp(rule.forbidPattern);
      const importRegex = /^\s*import\s+[^;]*?from\s+["']([^"']+)["']/gm;
      for (const mod of input.graph.modules) {
        if (rule.fromModules && rule.fromModules.length > 0 && !rule.fromModules.includes(mod.name)) {
          continue;
        }
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) {
          continue;
        }
        const candidateFiles = new Set<string>([
          mod.file.replaceAll("\\", "/"),
          ...mod.providers.map((p) => p.file.replaceAll("\\", "/")),
          ...mod.controllers.map((c) => c.file.replaceAll("\\", "/")),
        ]);
        const modDir = mod.file.replaceAll("\\", "/").replace(/\/[^/]+$/, "/");
        if (modDir && modDir !== mod.file.replaceAll("\\", "/")) {
          for (const key of sourceByFile.keys()) {
            if (key.startsWith(modDir) || key.includes(`/${modDir}`)) {
              candidateFiles.add(key);
            }
          }
        }
        for (const file of candidateFiles) {
          const normalizedFile = file.replaceAll("\\", "/");
          const content =
            sourceByFile.get(normalizedFile)
            ?? [...sourceByFile.entries()].find(([k]) => k.endsWith(`/${normalizedFile}`) || normalizedFile.endsWith(`/${k}`))?.[1];
          if (!content) continue;
          importRegex.lastIndex = 0;
          let match: RegExpExecArray | null;
          while ((match = importRegex.exec(content)) !== null) {
            const specifier = match[1]!;
            if (!targetRegex.test(specifier)) continue;
            const line = content.slice(0, match.index).split(/\r?\n/).length;
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4201",
              file,
              line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}" forbids module "${mod.name}" from importing "${specifier}".`,
              suggestion: `Remove or invert dependency on "${specifier}" via an exported application port.`,
            });
          }
        }
      }
      continue;
    }

    if (rule.kind === "require-command-governance") {
      for (const mod of input.graph.modules) {
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;
        for (const cmd of mod.commands) {
          if (rule.requirePermission && !cmd.permission) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4202",
              file: mod.file,
              line: mod.line,
              message: `Architecture rule "${rule.id}": Command "${cmd.name}" in "${mod.name}" must declare an explicit permission.`,
            });
          }
          if (rule.requireAudit && !cmd.audit) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4202",
              file: mod.file,
              line: mod.line,
              message: `Architecture rule "${rule.id}": Command "${cmd.name}" in "${mod.name}" must declare an audit event.`,
            });
          }
          if (rule.requireIdempotency && cmd.idempotency !== "required") {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4202",
              file: mod.file,
              line: mod.line,
              message: `Architecture rule "${rule.id}": Command "${cmd.name}" in "${mod.name}" must require idempotency.`,
            });
          }
          if (rule.requireAspects && rule.requireAspects.length > 0) {
            const boundNames = new Set([
              ...(mod.aspects ?? []).map((a) => a.name),
              ...(cmd.aspects ?? []).map((a) => a.name),
            ]);
            for (const requiredAspect of rule.requireAspects) {
              if (!boundNames.has(requiredAspect)) {
                diagnostics.push({
                  severity,
                  code: `arch-rule-${rule.id}`,
                  errorCode: "SC4202",
                  file: mod.file,
                  line: mod.line,
                  message: `Architecture rule "${rule.id}": Command "${cmd.name}" must bind static aspect "${requiredAspect}".`,
                });
              }
            }
          }
        }
      }
      continue;
    }

    if (rule.kind === "forbid-controller-write-sql") {
      const writeSqlRegex = /\b(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE\s+TABLE)\b/i;
      for (const mod of input.graph.modules) {
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;
        for (const ctrl of mod.controllers) {
          const content = sourceByFile.get(ctrl.file.replaceAll("\\", "/"));
          if (!content) continue;
          const match = writeSqlRegex.exec(content);
          if (!match) continue;
          const line = content.slice(0, match.index).split(/\r?\n/).length;
          diagnostics.push({
            severity,
            code: `arch-rule-${rule.id}`,
            errorCode: "SC4203",
            file: ctrl.file,
            line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": Controller "${ctrl.className}" contains direct mutating SQL; route writes through a Durable @Command.`,
          });
        }
      }
      continue;
    }

    if (rule.kind === "forbid-shared-business-io") {
      const sharedPrefixes = (rule.sharedPaths ?? ["shared/", "common/", "lib/", "utils/"])
        .map((entry) => entry.replaceAll("\\", "/").replace(/^\.\//, ""));
      const forbiddenTokens = rule.forbidPatterns ?? [
        "@supacloud/db",
        "@supacloud/db-zenstack",
        "@supacloud/commands",
        "generated/tx",
        "createZenStackDatabase",
        "createBunSqlHost",
        "createTypeBoxTransactionalCommand",
        "ModelCommand",
        "DecoratedModelCommand",
      ];
      const importRegex = /^\s*import\s+[^;]*?from\s+["']([^"']+)["']/gm;
      for (const source of input.sourceFiles ?? []) {
        const normalized = source.file.replaceAll("\\", "/").replace(/^\.\//, "");
        if (/(?:^|\/)(?:web|client|browser|frontend)\//.test(normalized)) {
          continue;
        }
        if (!sharedPrefixes.some((prefix) => normalized.startsWith(prefix) || normalized.includes(`/${prefix}`))) {
          continue;
        }
        let reported = false;
        importRegex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = importRegex.exec(source.content)) !== null) {
          const specifier = match[1] ?? "";
          const hitsFeature = /(?:^|\/)features\//.test(specifier);
          const hitsForbidden = forbiddenTokens.some((token) => specifier === token || specifier.startsWith(`${token}/`) || specifier.endsWith(`/${token}`));
          if (!hitsFeature && !hitsForbidden) continue;
          const line = source.content.slice(0, match.index).split(/\r?\n/).length;
          diagnostics.push({
            severity,
            code: `arch-rule-${rule.id}`,
            errorCode: "SC4204",
            file: source.file,
            line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": shared utility "${normalized}" must not import "${specifier}" (database, command ledger, or feature slice).`,
            suggestion: "Keep src/shared/ pure (contracts, tokens, pure helpers); place persistence and business rules in src/features/<feature>/ or src/host/.",
          });
          reported = true;
        }
        if (!reported) {
          for (const token of forbiddenTokens) {
            const idx = source.content.indexOf(token);
            if (idx === -1) continue;
            const line = source.content.slice(0, idx).split(/\r?\n/).length;
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4204",
              file: source.file,
              line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": shared utility "${normalized}" references business/IO primitive "${token}".`,
              suggestion: "Move persistence and command orchestration into the owning feature slice or src/host/.",
            });
            break;
          }
        }
      }
      continue;
    }

    if (rule.kind === "forbid-unowned-src-files") {
      const allowPaths = (rule.allowPaths ?? [
        "app.module.ts",
        "application.ts",
        "index.ts",
        "main.ts",
        "host/",
        "shared/",
        "aspects/",
        "delivery-host.ts",
        "worker-host.ts",
      ]).map((entry) => entry.replaceAll("\\", "/").replace(/^\.\//, ""));
      const ownedFiles = new Set<string>();
      const ownedDirs = new Set<string>();
      const registerOwnedFile = (raw: string | undefined) => {
        if (!raw) return;
        const norm = raw.replaceAll("\\", "/").replace(/^\.\//, "");
        ownedFiles.add(norm);
      };
      for (const mod of input.graph.modules) {
        const normModFile = mod.file.replaceAll("\\", "/").replace(/^\.\//, "");
        ownedFiles.add(normModFile);
        const lastSlash = normModFile.lastIndexOf("/");
        if (lastSlash > 0) {
          ownedDirs.add(normModFile.slice(0, lastSlash + 1));
        }
        registerOwnedFile(mod.featureSpec?.file);
        for (const p of mod.providers) registerOwnedFile(p.file);
        for (const c of mod.controllers) registerOwnedFile(c.file);
        for (const cmd of mod.commands) registerOwnedFile(cmd.file);
        for (const asp of mod.aspects ?? []) registerOwnedFile(asp.file);
        for (const cmd of mod.commands) {
          for (const asp of cmd.aspects ?? []) registerOwnedFile(asp.file);
        }
        for (const ctrl of mod.controllers) {
          for (const route of ctrl.routes) {
            for (const asp of route.aspects ?? []) registerOwnedFile(asp.file);
          }
        }
        for (const job of mod.jobs ?? []) {
          for (const asp of job.aspects ?? []) registerOwnedFile(asp.file);
        }
        for (const handlerFile of input.graph.moduleHandlerFiles?.[mod.name] ?? []) {
          registerOwnedFile(handlerFile);
        }
      }
      for (const source of input.sourceFiles ?? []) {
        const norm = source.file.replaceAll("\\", "/").replace(/^\.\//, "");
        if (
          /(?:^|\/)(?:web|client|browser|frontend|generated|dist|node_modules)\//.test(norm)
          || /\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)
          || /\.(?:svelte|vue)$/.test(norm)
        ) {
          continue;
        }
        const isAllowed = allowPaths.some((allowed) =>
          allowed.endsWith("/") ? norm.startsWith(allowed) : norm === allowed,
        );
        const isOwned =
          ownedFiles.has(norm)
          || [...ownedDirs].some((dir) => norm.startsWith(dir));
        if (!isAllowed && !isOwned) {
          const rootAppMod = input.graph.modules.find((m) =>
            (m.tags ?? []).includes("type:app") || m.name === "app" || m.name === "application-root");
          const modMatch = /@Module\s*\(\s*\{[\s\S]*?\}\s*\)[\s\S]*?\bexport\s+class\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(source.content);
          let sc4205Fix: Diagnostic["fix"] | undefined;
          if (rootAppMod && modMatch?.[1]) {
            const rootDir = posix.dirname(rootAppMod.file.replaceAll("\\", "/").replace(/^\.\//, ""));
            const relImport = posix.relative(rootDir === "." ? "" : rootDir, norm).replace(/\.(?:ts|mts|cts)$/, "");
            const importPath = relImport.startsWith(".") ? relImport : `./${relImport}`;
            sc4205Fix = {
              type: "add_module_import",
              targetFile: rootAppMod.file,
              module: rootAppMod.name,
              importPath,
              symbol: modMatch[1],
              targetModule: rootAppMod.name,
            };
          }
          diagnostics.push({
            severity,
            code: `arch-rule-${rule.id}`,
            errorCode: "SC4205",
            file: source.file,
            line: 1,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": source file "${norm}" is not owned by any declared @Module feature slice or allowed host entry.`,
            suggestion: "Move feature logic under src/features/<feature>/ or declare it inside a @Module, or place pure helpers under src/shared/.",
            ...(sc4205Fix ? { fix: sc4205Fix } : {}),
          });
        }
      }
      continue;
    }

    if (rule.kind === "forbid-client-write-bypass") {
      const clientPrefixes = (rule.clientPaths ?? ["web/", "client/", "browser/", "frontend/"])
        .map((entry) => entry.replaceAll("\\", "/").replace(/^\.\//, ""));
      const bypassMatchers: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
        { label: "SUPABASE_SERVICE_ROLE_KEY", regex: /\bSUPABASE_SERVICE_ROLE_KEY\b/ },
        { label: "service_role", regex: /\bservice_role\b/ },
        { label: "/_supacloud/control/", regex: /\/_supacloud\/control\// },
        { label: "createBunSqlHost", regex: /\bcreateBunSqlHost\b/ },
        { label: "@supacloud/db-zenstack", regex: /["']@supacloud\/db-zenstack(?:\/[^"']*)?["']/ },
        { label: "@supacloud/commands", regex: /["']@supacloud\/commands(?:\/[^"']*)?["']/ },
      ];
      for (const source of input.sourceFiles ?? []) {
        const norm = source.file.replaceAll("\\", "/").replace(/^\.\//, "");
        const isClient =
          clientPrefixes.some((prefix) => norm.startsWith(prefix) || norm.includes(`/${prefix}`))
          || /\.(?:client\.(?:ts|js)|tsx|vue|svelte)$/.test(norm);
        if (!isClient) continue;
        for (const matcher of bypassMatchers) {
          const match = matcher.regex.exec(source.content);
          if (!match) continue;
          const line = source.content.slice(0, match.index).split(/\r?\n/).length;
          if (matcher.label === "service_role") {
            const lineText = source.content.split(/\r?\n/)[line - 1] ?? "";
            if (/claims\.role\s*===\s*["']service_role["']/.test(lineText)) {
              continue;
            }
          }
          diagnostics.push({
            severity,
            code: `arch-rule-${rule.id}`,
            errorCode: "SC4206",
            file: source.file,
            line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": client/frontend file "${norm}" references "${matcher.label}", bypassing server command governance or leaking privileged credentials.`,
            suggestion: "Use @supacloud/js or generated/slices.ts with an authenticated session; never expose service_role or server DB/command primitives to client code.",
            ...(matcher.label === "SUPABASE_SERVICE_ROLE_KEY"
              ? {
                  fix: {
                    type: "replace_client_service_role_env" as const,
                    targetFile: source.file,
                  },
                }
              : {}),
          });
          break;
        }
      }
      continue;
    }

    if (rule.kind === "forbid-cross-feature-table-write") {
      const normalizeIdent = (raw: string): string => raw.toLowerCase().replace(/[^a-z0-9]/g, "");
      const singularizeKey = (norm: string): string => {
        if (norm.endsWith("ies") && norm.length > 3) return `${norm.slice(0, -3)}y`;
        if ((norm.endsWith("ses") || norm.endsWith("xes") || norm.endsWith("zes")) && norm.length > 3) return norm.slice(0, -2);
        if (norm.endsWith("s") && !norm.endsWith("ss") && norm.length > 1) return norm.slice(0, -1);
        return norm;
      };
      const registerOwnerKeys = (map: Map<string, string>, key: string, ownerModule: string) => {
        const norm = normalizeIdent(key);
        if (!norm) return;
        const sing = singularizeKey(norm);
        map.set(norm, ownerModule);
        map.set(sing, ownerModule);
        map.set(`${sing}s`, ownerModule);
      };

      const ownerByKey = new Map<string, string>();
      const allowModules = new Set(rule.allowModules ?? []);
      const modDirEntries: Array<{ readonly dir: string; readonly moduleName: string; readonly skip: boolean }> = [];

      for (const mod of input.graph.modules) {
        const normModFile = mod.file.replaceAll("\\", "/").replace(/^\.\//, "");
        const lastSlash = normModFile.lastIndexOf("/");
        const modDir = lastSlash > 0 ? normModFile.slice(0, lastSlash + 1) : "";
        const isRootApp = mod.name === "app" || (mod.tags ?? []).includes("type:app") || modDir === "";
        const isTxModule =
          (mod.tags ?? []).includes("type:tx-command")
          || allowModules.has(mod.name)
          || mod.commands.some((cmd) => cmd.className.endsWith("TxCommand"));

        if (modDir !== "" && !isRootApp) {
          modDirEntries.push({ dir: modDir, moduleName: mod.name, skip: isTxModule });
        }
        if (!isRootApp && !isTxModule) {
          registerOwnerKeys(ownerByKey, mod.name, mod.name);
        }
      }

      if (input.catalog) {
        const moduleNameByKey = new Map<string, string>(ownerByKey);
        for (const model of input.catalog.models) {
          if (model.ignored) continue;
          const byModel = moduleNameByKey.get(normalizeIdent(model.name)) ?? moduleNameByKey.get(singularizeKey(normalizeIdent(model.name)));
          const byTable = moduleNameByKey.get(normalizeIdent(model.table)) ?? moduleNameByKey.get(singularizeKey(normalizeIdent(model.table)));
          const resolvedOwner = byTable ?? byModel;
          if (resolvedOwner) {
            registerOwnerKeys(ownerByKey, model.name, resolvedOwner);
            registerOwnerKeys(ownerByKey, model.table, resolvedOwner);
          }
        }
      }

      if (rule.tableOwnership) {
        for (const [tableOrModel, ownerMod] of Object.entries(rule.tableOwnership)) {
          registerOwnerKeys(ownerByKey, tableOrModel, ownerMod);
        }
      }

      const dbWriteRegex = /(?:\.db|\btx)\.([A-Za-z_][A-Za-z0-9_]*)\.(?:create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(/g;
      const sqlWriteRegex = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:"?public"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?/gi;

      for (const source of input.sourceFiles ?? []) {
        const norm = source.file.replaceAll("\\", "/").replace(/^\.\//, "");
        if (/\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)) continue;
        if (/^(?:web|client|browser|frontend)\//.test(norm)) continue;
        const ownerEntry = modDirEntries.find((entry) => norm.startsWith(entry.dir));
        if (!ownerEntry || ownerEntry.skip) continue;

        let matchedTarget: { readonly label: string; readonly owner: string; readonly line: number } | undefined;
        for (const regex of [dbWriteRegex, sqlWriteRegex]) {
          regex.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = regex.exec(source.content)) !== null) {
            const rawTarget = m[1];
            if (!rawTarget) continue;
            const normTarget = normalizeIdent(rawTarget);
            const targetOwner = ownerByKey.get(normTarget) ?? ownerByKey.get(singularizeKey(normTarget));
            if (targetOwner && targetOwner !== ownerEntry.moduleName) {
              const line = source.content.slice(0, m.index).split(/\r?\n/).length;
              matchedTarget = { label: rawTarget, owner: targetOwner, line };
              break;
            }
          }
          if (matchedTarget) break;
        }

        if (matchedTarget) {
          diagnostics.push({
            severity,
            code: `arch-rule-${rule.id}`,
            errorCode: "SC4207",
            file: source.file,
            line: matchedTarget.line,
            message:
              rule.message
              ?? `Architecture rule "${rule.id}": module "${ownerEntry.moduleName}" writes table/model "${matchedTarget.label}" owned by module "${matchedTarget.owner}".`,
            suggestion: `Delegate mutations to an exported Port/Command of module "${matchedTarget.owner}", or use \`supacloud app generate --kind tx-command\` for cross-model atomic transactions.`,
          });
        }
      }
      continue;
    }

    if (rule.kind === "forbid-cross-feature-deep-import") {
      const stripExt = (p: string): string => p.replace(/\.(?:ts|mts|cts|js|mjs)$/, "");
      const normFeaturePath = (p: string): string =>
        p.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^src\//, "");

      const moduleFiles = new Set<string>();
      const txCommandFeatures = new Set<string>();
      const allowedModuleSet = new Set(rule.allowModules ?? []);
      const allowedPublicSet = new Set(
        (rule.allowPublicFiles ?? []).map((entry) => stripExt(normFeaturePath(entry))),
      );

      for (const mod of input.graph.modules) {
        const modNorm = normFeaturePath(mod.file);
        moduleFiles.add(stripExt(modNorm));
        const modMatch = /^features\/([^/]+)\//.exec(modNorm);
        const modFeature = modMatch?.[1];
        if (
          modFeature
          && ((mod.tags ?? []).includes("type:tx-command") || allowedModuleSet.has(mod.name))
        ) {
          txCommandFeatures.add(modFeature);
        }
      }

      const publicBaseRegex = /^(?:index|module|contracts|tokens|ports|types)$|\.(?:contracts|schema|ports|tokens|types|module)$/;
      const staticImportRegex = /^\s*import\s+(?!type\b)(?:[^"'\n]*?\bfrom\s+)?["'](\.[^"']+)["']/gm;
      const sharedFeatureNames = new Set(["shared", "common", "lib", "utils"]);

      for (const source of input.sourceFiles ?? []) {
        const norm = normFeaturePath(source.file);
        if (/\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)) continue;
        const ownerMatch = /^features\/([^/]+)\//.exec(norm);
        if (!ownerMatch?.[1]) continue;
        const ownerFeature = ownerMatch[1];
        if (sharedFeatureNames.has(ownerFeature) || txCommandFeatures.has(ownerFeature) || allowedModuleSet.has(ownerFeature)) {
          continue;
        }

        staticImportRegex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = staticImportRegex.exec(source.content)) !== null) {
          const specifier = match[1];
          if (!specifier) continue;
          const resolved = stripExt(posix.normalize(posix.join(posix.dirname(norm), specifier)));
          const targetMatch = /^features\/([^/]+)\/(.+)$/.exec(resolved);
          if (!targetMatch?.[1] || !targetMatch[2]) continue;
          const targetFeature = targetMatch[1];
          const targetRest = targetMatch[2];
          if (targetFeature === ownerFeature || sharedFeatureNames.has(targetFeature)) {
            continue;
          }

          const baseName = basename(targetRest);
          const isPublic =
            moduleFiles.has(resolved)
            || allowedPublicSet.has(resolved)
            || publicBaseRegex.test(baseName)
            || targetRest === `${targetFeature}.module`;

          if (!isPublic) {
            const line = source.content.slice(0, match.index).split(/\r?\n/).length;
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4208",
              file: source.file,
              line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": feature "${ownerFeature}" deeply imports internal file "${specifier}" from feature "${targetFeature}".`,
              suggestion: `Import shared contracts from "../${targetFeature}/${targetFeature}.contracts" or depend on an exported port via @Module({ imports: [...] }).`,
            });
          }
        }
      }
      continue;
    }

    if (rule.kind === "forbid-unguarded-mutation-route") {
      const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
      const allowPaths = rule.allowPaths ?? [
        "/auth",
        "/login",
        "/logout",
        "/webhook",
        "/webhooks",
        "/health",
        "/search",
        "/query",
        "/graphql",
      ];
      for (const mod of input.graph.modules) {
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;
        if (rule.allowModules?.includes(mod.name)) continue;
        for (const ctrl of mod.controllers) {
          const content = sourceByFile.get(ctrl.file.replaceAll("\\", "/"))
            ?? sourceByFile.get(ctrl.file.replaceAll("\\", "/").replace(/^\.\//, ""));
          for (const route of ctrl.routes) {
            const method = route.method.toUpperCase();
            if (!MUTATING_METHODS.has(method)) continue;
            const hasGovernedCommand =
              Boolean(route.command)
              || Boolean(featureTransitionForRoute(mod, ctrl, route)?.command)
              || (Boolean(route.permission) && route.idempotency === "required");
            if (hasGovernedCommand) continue;
            const fullPath = `${ctrl.path.replace(/\/$/, "")}/${route.path.replace(/^\//, "")}`.replace(/\/+/g, "/") || "/";
            const normalizedPath = fullPath.toLowerCase();
            const isAllowed = allowPaths.some((allowed) => {
              const normAllowed = allowed.toLowerCase();
              return normalizedPath === normAllowed
                || normalizedPath.startsWith(`${normAllowed}/`)
                || normalizedPath.includes(`${normAllowed}/`)
                || normalizedPath.endsWith(normAllowed);
            });
            if (isAllowed) continue;
            let line = 1;
            if (content) {
              const dec = `@${method[0]}${method.slice(1).toLowerCase()}(`;
              const decIdx = content.indexOf(dec);
              if (decIdx >= 0) {
                line = content.slice(0, decIdx).split(/\r?\n/).length;
              }
            }
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4209",
              file: ctrl.file,
              line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": Mutating route ${method} ${fullPath} on "${ctrl.className}" has no bound @Command, bypassing permission/transaction/idempotency/audit AOP.`,
              suggestion: `Bind a Durable @Command on ${method} ${fullPath} (command: YourCommand), or allow-list non-mutating/auth/webhook paths via allowPaths.`,
            });
          }
        }
      }
      continue;
    }

    if (rule.kind === "module-dependency") {
      const outboundByConsumer = new Map<string, ModuleFabricAccessEdge[]>();
      for (const targetMod of input.graph.modules) {
        for (const edge of collectModuleConsumers(input.graph, targetMod)) {
          const list = outboundByConsumer.get(edge.consumer.name) ?? [];
          list.push(edge);
          outboundByConsumer.set(edge.consumer.name, list);
        }
      }
      const describeEdge = (edge: ModuleFabricAccessEdge): string => {
        switch (edge.kind) {
          case "direct-import":
            return `direct @Module import`;
          case "re-exported-module":
            return `re-exported module chain ${edge.chain.join(" -> ")}`;
          case "re-exported-provider":
            return `re-exported provider "${edge.token}"`;
          case "root-provider":
            return `providedIn: "root" provider "${edge.token}"`;
          case "transitive-import":
            return `transitive import chain ${edge.chain.join(" -> ")}`;
        }
      };

      for (const mod of input.graph.modules) {
        if (rule.fromModules && rule.fromModules.length > 0) {
          if (!rule.fromModules.includes(mod.name)) continue;
        } else if (mod.className === "SupaCloudRootProviders") {
          continue;
        }
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) {
          continue;
        }

        const outboundEdges = outboundByConsumer.get(mod.name) ?? [];
        for (const edge of outboundEdges) {
          const target = edge.target;
          const targetTags = target.tags ?? [];
          const directRemoveFix: Diagnostic["fix"] | undefined = edge.kind === "direct-import"
            ? {
                type: "remove_module_import",
                targetFile: mod.file,
                targetModule: mod.name,
                importedModule: target.name,
                importedSymbol: target.className,
              }
            : undefined;

          if (rule.forbidDependOnModules?.includes(target.name)) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4217",
              file: mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}" forbids module "${mod.name}" from depending on module "${target.name}" (${describeEdge(edge)}).`,
              suggestion: `Remove "${target.name}" from "${mod.name}" dependencies or invert the dependency via an application port.`,
              ...(directRemoveFix ? { fix: directRemoveFix } : {}),
            });
            continue;
          }

          const forbiddenTag = rule.forbidDependOnModulesWithTags?.find((t) => targetTags.includes(t));
          if (forbiddenTag !== undefined) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4217",
              file: mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}" forbids module "${mod.name}" from depending on module "${target.name}" carrying forbidden tag "${forbiddenTag}" (${describeEdge(edge)}).`,
              suggestion: `Remove dependency on "${target.name}" or extract shared contracts into an allowed module layer.`,
              ...(directRemoveFix ? { fix: directRemoveFix } : {}),
            });
            continue;
          }

          if (target.className === "SupaCloudRootProviders") {
            continue;
          }

          if (
            rule.onlyDependOnModules
            && rule.onlyDependOnModules.length > 0
            && !rule.onlyDependOnModules.includes(target.name)
          ) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4217",
              file: mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": module "${mod.name}" may only depend on [${rule.onlyDependOnModules.join(", ")}], but depends on "${target.name}" (${describeEdge(edge)}).`,
              suggestion: `Remove dependency on "${target.name}" or add "${target.name}" to onlyDependOnModules if architecturally permitted.`,
              ...(directRemoveFix ? { fix: directRemoveFix } : {}),
            });
            continue;
          }

          if (
            rule.onlyDependOnModulesWithTags
            && rule.onlyDependOnModulesWithTags.length > 0
            && !rule.onlyDependOnModulesWithTags.some((t) => targetTags.includes(t))
          ) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4217",
              file: mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": module "${mod.name}" may only depend on modules tagged [${rule.onlyDependOnModulesWithTags.join(", ")}], but "${target.name}" has tags [${targetTags.join(", ") || "none"}] (${describeEdge(edge)}).`,
              suggestion: `Depend only on modules carrying [${rule.onlyDependOnModulesWithTags.join(", ")}] or tag "${target.name}" appropriately.`,
              ...(directRemoveFix ? { fix: directRemoveFix } : {}),
            });
          }
        }
      }
      continue;
    }

    if (rule.kind === "require-naming-convention") {
      const nc = rule.namingConventions;
      const ctrlRegex = nc.controllerClassPattern !== undefined ? new RegExp(nc.controllerClassPattern) : undefined;
      const cmdRegex = nc.commandClassPattern !== undefined ? new RegExp(nc.commandClassPattern) : undefined;
      const jobRegex = nc.jobClassPattern !== undefined ? new RegExp(nc.jobClassPattern) : undefined;
      const rawRoutePrefix = nc.routePathPrefix?.trim();
      const normalizedRoutePrefix = rawRoutePrefix === undefined
        ? undefined
        : rawRoutePrefix === "/"
          ? "/"
          : (rawRoutePrefix.startsWith("/") ? rawRoutePrefix : `/${rawRoutePrefix}`).replace(/\/+$/, "");

      for (const mod of input.graph.modules) {
        if (mod.className === "SupaCloudRootProviders") continue;
        if (rule.modules && rule.modules.length > 0 && !rule.modules.includes(mod.name)) continue;
        if (rule.matchTags && rule.matchTags.length > 0 && !rule.matchTags.some((t) => (mod.tags ?? []).includes(t))) continue;

        for (const ctrl of mod.controllers) {
          if (ctrlRegex && !ctrlRegex.test(ctrl.className)) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4216",
              file: ctrl.file,
              line: 1,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": Controller class "${ctrl.className}" in module "${mod.name}" must match pattern /${nc.controllerClassPattern!}/.`,
              suggestion: `Rename "${ctrl.className}" to match /${nc.controllerClassPattern!}/.`,
            });
          }
          if (normalizedRoutePrefix !== undefined && normalizedRoutePrefix !== "/") {
            for (const route of ctrl.routes) {
              const fullPath = joinRoutePaths(ctrl.path, route.path);
              if (fullPath !== normalizedRoutePrefix && !fullPath.startsWith(`${normalizedRoutePrefix}/`)) {
                diagnostics.push({
                  severity,
                  code: `arch-rule-${rule.id}`,
                  errorCode: "SC4216",
                  file: ctrl.file,
                  line: 1,
                  message:
                    rule.message
                    ?? `Architecture rule "${rule.id}": Route ${route.method} ${fullPath} on "${ctrl.className}" in module "${mod.name}" must start with path prefix "${normalizedRoutePrefix}".`,
                  suggestion: `Mount "${ctrl.className}" or route "${route.handler}" under "${normalizedRoutePrefix}".`,
                });
              }
            }
          }
        }

        for (const cmd of mod.commands) {
          if (cmdRegex && !cmdRegex.test(cmd.className)) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4216",
              file: cmd.file ?? mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": Command class "${cmd.className}" in module "${mod.name}" must match pattern /${nc.commandClassPattern!}/.`,
              suggestion: `Rename "${cmd.className}" to match /${nc.commandClassPattern!}/.`,
            });
          }
          if (
            nc.commandNamePrefixMode === "module"
            && !cmd.name.startsWith(`${mod.name}.`)
            && !cmd.name.startsWith(`${mod.name}:`)
          ) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4216",
              file: cmd.file ?? mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": Command "${cmd.name}" (${cmd.className}) in module "${mod.name}" must be prefixed with "${mod.name}." or "${mod.name}:".`,
              suggestion: `Rename command "${cmd.name}" to "${mod.name}.${cmd.name}".`,
            });
          }
        }

        for (const job of mod.jobs ?? []) {
          if (jobRegex && !jobRegex.test(job.className)) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4216",
              file: mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": Job class "${job.className}" in module "${mod.name}" must match pattern /${nc.jobClassPattern!}/.`,
              suggestion: `Rename "${job.className}" to match /${nc.jobClassPattern!}/.`,
            });
          }
          if (
            nc.jobNamePrefixMode === "module"
            && !job.name.startsWith(`${mod.name}.`)
            && !job.name.startsWith(`${mod.name}:`)
          ) {
            diagnostics.push({
              severity,
              code: `arch-rule-${rule.id}`,
              errorCode: "SC4216",
              file: mod.file,
              line: mod.line,
              message:
                rule.message
                ?? `Architecture rule "${rule.id}": Job "${job.name}" (${job.className}) in module "${mod.name}" must be prefixed with "${mod.name}." or "${mod.name}:".`,
              suggestion: `Rename job "${job.name}" to "${mod.name}.${job.name}".`,
            });
          }
        }
      }
      continue;
    }
  }

  return diagnostics;
}

export const DEFAULT_ANTI_SPAGHETTI_RULES: readonly ArchitectureRule[] = [
  { id: "no-controller-write-sql", kind: "forbid-controller-write-sql", severity: "error" },
  { id: "no-shared-business-io", kind: "forbid-shared-business-io", severity: "error" },
  { id: "no-client-write-bypass", kind: "forbid-client-write-bypass", severity: "error" },
  { id: "no-unowned-src-files", kind: "forbid-unowned-src-files", severity: "error" },
  { id: "no-cross-feature-table-write", kind: "forbid-cross-feature-table-write", severity: "warn" },
  { id: "no-cross-feature-deep-import", kind: "forbid-cross-feature-deep-import", severity: "error" },
  { id: "no-unguarded-mutation-route", kind: "forbid-unguarded-mutation-route", severity: "warn" },
];

/** Returns built-in anti-spaghetti architecture rules tuned for a progressive governance profile. */
export function antiSpaghettiRulesForGovernance(profile: GovernanceProfileName): ArchitectureRule[] {
  if (profile === "starter") {
    return [
      { id: "no-controller-write-sql", kind: "forbid-controller-write-sql", severity: "error" },
      { id: "no-shared-business-io", kind: "forbid-shared-business-io", severity: "error" },
      { id: "no-client-write-bypass", kind: "forbid-client-write-bypass", severity: "error" },
      { id: "no-unowned-src-files", kind: "forbid-unowned-src-files", severity: "warn" },
      { id: "no-cross-feature-deep-import", kind: "forbid-cross-feature-deep-import", severity: "warn" },
      { id: "no-unguarded-mutation-route", kind: "forbid-unguarded-mutation-route", severity: "warn" },
    ];
  }
  if (profile === "enterprise") {
    return [
      { id: "no-controller-write-sql", kind: "forbid-controller-write-sql", severity: "error" },
      { id: "no-shared-business-io", kind: "forbid-shared-business-io", severity: "error" },
      { id: "no-client-write-bypass", kind: "forbid-client-write-bypass", severity: "error" },
      { id: "no-unowned-src-files", kind: "forbid-unowned-src-files", severity: "error" },
      { id: "no-cross-feature-table-write", kind: "forbid-cross-feature-table-write", severity: "error" },
      { id: "no-cross-feature-deep-import", kind: "forbid-cross-feature-deep-import", severity: "error" },
      { id: "no-unguarded-mutation-route", kind: "forbid-unguarded-mutation-route", severity: "error" },
      {
        id: "require-command-governance",
        kind: "require-command-governance",
        requirePermission: true,
        requireAudit: true,
        requireIdempotency: true,
        severity: "error",
      },
    ];
  }
  return DEFAULT_ANTI_SPAGHETTI_RULES.map((rule) => ({ ...rule }));
}

const ENV_ACCESS_REGEX =
  /\b(?:process\.env\.([A-Z0-9_]+)|process\.env\[["']([A-Z0-9_]+)["']\]|Bun\.env\.([A-Z0-9_]+)|Deno\.env\.get\(\s*["']([A-Z0-9_]+)["']\s*\))/g;

function isClientFile(filePath: string, patterns: readonly RegExp[]): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return patterns.some((re) => re.test(normalized));
}

/**
 * Compile-time contract verification for declared environment variables & secrets:
 * - `SC4210` warn on undeclared env reads
 * - `SC4211` error when required env keys are missing in `providedEnv`
 * - `SC4212` error when provided values violate `enum` or `pattern`
 * - `SC4213` error when a `secret: true` env var is read from client/browser code
 */
export function lintEnvContract(input: {
  readonly envSchema: EnvSchemaConfig;
  readonly sourceFiles: readonly SourceTextFile[];
  readonly providedEnv?: Readonly<Record<string, string | undefined>>;
  readonly clientPathPatterns?: readonly RegExp[];
}): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const clientPatterns = input.clientPathPatterns ?? [
    /(?:^|\/)(?:web|client|browser|frontend)\//i,
    /\.client\.(?:ts|js)$/i,
    /\.(?:tsx|vue|svelte)$/i,
  ];

  for (const source of input.sourceFiles) {
    ENV_ACCESS_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ENV_ACCESS_REGEX.exec(source.content)) !== null) {
      const envName = match[1] ?? match[2] ?? match[3] ?? match[4];
      if (!envName) continue;
      const line = source.content.slice(0, match.index).split(/\r?\n/).length;
      const rule = input.envSchema[envName];
      if (!rule) {
        diagnostics.push({
          severity: "warn",
          code: "env-undeclared-variable",
          errorCode: "SC4210",
          file: source.file,
          line,
          message: `Environment variable "${envName}" is accessed but not declared in supacloud.config envSchema.`,
          suggestion: `Declare "${envName}" under envSchema in supacloud.config.ts.`,
        });
        continue;
      }
      if (rule.secret && isClientFile(source.file, clientPatterns)) {
        diagnostics.push({
          severity: "error",
          code: "env-secret-in-client",
          errorCode: "SC4213",
          file: source.file,
          line,
          message: `Secret environment variable "${envName}" must never be referenced in browser/client code (${source.file}).`,
          suggestion: `Move access to a server Command, Query, or Edge Function runtime.`,
        });
      }
    }
  }

  if (input.providedEnv) {
    for (const [name, rule] of Object.entries(input.envSchema)) {
      const val = input.providedEnv[name];
      if (rule.required && (val === undefined || val === "")) {
        diagnostics.push({
          severity: "error",
          code: "env-missing-required",
          errorCode: "SC4211",
          message: `Required environment variable "${name}" is missing from target environment bindings.`,
        });
        continue;
      }
      if (val !== undefined && val !== "") {
        if (rule.enum && rule.enum.length > 0 && !rule.enum.includes(val)) {
          diagnostics.push({
            severity: "error",
            code: "env-invalid-enum",
            errorCode: "SC4212",
            message: `Environment variable "${name}" value must be one of: ${rule.enum.join(", ")}.`,
          });
        }
        if (rule.pattern) {
          const re = new RegExp(rule.pattern);
          if (!re.test(val)) {
            diagnostics.push({
              severity: "error",
              code: "env-invalid-pattern",
              errorCode: "SC4212",
              message: `Environment variable "${name}" fails required pattern ${rule.pattern}.`,
            });
          }
        }
      }
    }
  }

  return diagnostics;
}

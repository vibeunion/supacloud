import type { ApplicationGraph, Diagnostic } from "./types";

export type ArchitectureRule =
  | {
      readonly id: string;
      readonly kind: "forbid-import";
      readonly fromModules?: readonly string[];
      readonly forbidPattern: string;
      readonly severity?: "error" | "warn";
      readonly message?: string;
    }
  | {
      readonly id: string;
      readonly kind: "require-command-governance";
      readonly modules?: readonly string[];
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
    }
  }

  return diagnostics;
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
    /(?:^|\/)(?:client|browser|frontend)\//i,
    /\.client\.(?:ts|js)$/i,
    /\.svelte$/i,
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

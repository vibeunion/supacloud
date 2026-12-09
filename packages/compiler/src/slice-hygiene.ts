import * as ts from "@supacloud/db/typescript";
import type { SourceTextFile } from "./architecture-governance";
import type { ApplicationGraph, Diagnostic, SliceHygieneOptions } from "./types";

export const SLICE_HYGIENE_DIAGNOSTIC_CODES = {
  "hygiene-file-too-large": { code: "SC4220", docsUrl: "https://supacloud.dev/errors/SC4220" },
  "hygiene-method-too-large": { code: "SC4221", docsUrl: "https://supacloud.dev/errors/SC4221" },
  "hygiene-dead-command": { code: "SC4222", docsUrl: "https://supacloud.dev/errors/SC4222" },
} as const;

const ROUTE_DECORATORS = new Set(["Get", "Post", "Put", "Patch", "Delete", "Head", "Options"]);

function countNonEmptyLines(text: string): number {
  return text.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

function isProductionServerFile(filePath: string): boolean {
  const norm = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    /(?:^|\/)(?:web|client|browser|frontend|generated|dist|node_modules)\//.test(norm)
    || /\.(?:test|spec|d)\.(?:ts|mts|cts|tsx)$/.test(norm)
    || /\.(?:svelte|vue)$/.test(norm)
  ) {
    return false;
  }
  return /\.(?:ts|mts|cts)$/.test(norm);
}

function decoratorNames(node: ts.Node): string[] {
  const decorators = ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
  const names: string[] = [];
  for (const dec of decorators) {
    const expr = dec.expression;
    if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
      names.push(expr.expression.text);
    } else if (ts.isIdentifier(expr)) {
      names.push(expr.text);
    }
  }
  return names;
}

function hasExternalIdentifierReference(
  sourceFiles: readonly { readonly file: string; readonly ast: ts.SourceFile }[],
  className: string,
  declaringFile: string,
  declarationStart: number,
  declarationEnd: number,
): boolean {
  for (const entry of sourceFiles) {
    const visit = (node: ts.Node): boolean => {
      if (
        entry.file === declaringFile
        && node.pos >= declarationStart
        && node.end <= declarationEnd
      ) {
        return false;
      }
      if (ts.isIdentifier(node) && node.text === className) {
        const parent = node.parent;
        // Ignore import/export specifier aliases only when nothing else uses them; wait: an export/import
        // still leaves a reference elsewhere if used, and a barrel re-export alone shouldn't count as live usage
        if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) {
          return false;
        }
        return true;
      }
      return ts.forEachChild(node, visit) ?? false;
    };
    if (visit(entry.ast)) return true;
  }
  return false;
}

/**
 * Compile-time slice hygiene linter:
 * - `SC4220`: oversized source file (> maxFileLines non-empty lines)
 * - `SC4221`: oversized `@Command.run()` or `@Controller` route method (> maxMethodLines non-empty lines)
 * - `SC4222`: dead `@Command` not bound to any route, feature transition, or caller
 */
export async function lintSliceHygiene(input: {
  readonly graph: ApplicationGraph;
  readonly sourceFiles: readonly SourceTextFile[];
  readonly options?: SliceHygieneOptions;
}): Promise<Diagnostic[]> {
  if (input.options?.enabled === false) return [];
  const severity = input.options?.severity ?? "warn";
  const maxFileLines = input.options?.maxFileLines ?? 400;
  const maxMethodLines = input.options?.maxMethodLines ?? 100;
  const detectDeadCommands = input.options?.detectDeadCommands ?? true;

  const diagnostics: Diagnostic[] = [];
  const parsedFiles: Array<{ file: string; content: string; ast: ts.SourceFile }> = [];

  for (const source of input.sourceFiles) {
    if (!isProductionServerFile(source.file)) continue;
    const nonEmpty = countNonEmptyLines(source.content);
    if (nonEmpty > maxFileLines) {
      const meta = SLICE_HYGIENE_DIAGNOSTIC_CODES["hygiene-file-too-large"];
      diagnostics.push({
        severity,
        code: "hygiene-file-too-large",
        errorCode: meta.code,
        docsUrl: meta.docsUrl,
        file: source.file,
        line: 1,
        message: `File "${source.file}" has ${nonEmpty} non-empty lines (budget: ${maxFileLines}).`,
        suggestion: "Extract pure domain rules into <feature>.rules.ts or split oversized slices into focused files.",
      });
    }
    const ast = await ts.createSourceFile(source.file, source.content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    parsedFiles.push({ file: source.file.replaceAll("\\", "/").replace(/^\.\//, ""), content: source.content, ast });
  }

  for (const entry of parsedFiles) {
    const visit = (node: ts.Node): void => {
      if (ts.isClassDeclaration(node)) {
        const clsDecorators = decoratorNames(node);
        const isCommand = clsDecorators.includes("Command");
        const isController = clsDecorators.includes("Controller");
        if (isCommand || isController) {
          for (const member of node.members) {
            if (!ts.isMethodDeclaration(member) || !member.body) continue;
            const methodName = ts.isIdentifier(member.name) ? member.name.text : member.name.getText(entry.ast);
            const methodDecorators = decoratorNames(member);
            const isTargetMethod =
              (isCommand && methodName === "run")
              || (isController && methodDecorators.some((name) => ROUTE_DECORATORS.has(name)));
            if (!isTargetMethod) continue;
            const methodLines = countNonEmptyLines(member.body.getText(entry.ast));
            if (methodLines > maxMethodLines) {
              const line = entry.ast.getLineAndCharacterOfPosition(member.getStart(entry.ast)).line + 1;
              const meta = SLICE_HYGIENE_DIAGNOSTIC_CODES["hygiene-method-too-large"];
              diagnostics.push({
                severity,
                code: "hygiene-method-too-large",
                errorCode: meta.code,
                docsUrl: meta.docsUrl,
                file: entry.file,
                line,
                message: `Method "${node.name?.text ?? "<anonymous>"}.${methodName}" has ${methodLines} non-empty lines (budget: ${maxMethodLines}).`,
                suggestion: "Keep Command.run() and Controller handlers concise; extract pure business calculations and branching into <feature>.rules.ts.",
              });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(entry.ast);
  }

  if (detectDeadCommands) {
    const boundCommands = new Set<string>();
    for (const mod of input.graph.modules) {
      for (const ctrl of mod.controllers) {
        for (const route of ctrl.routes) {
          if (route.command) boundCommands.add(route.command);
        }
      }
      for (const transition of mod.featureSpec?.transitions ?? []) {
        if (transition.command) boundCommands.add(transition.command);
      }
    }

    const registeredCommandClasses = new Set<string>();
    for (const mod of input.graph.modules) {
      for (const cmd of mod.commands) {
        registeredCommandClasses.add(cmd.className);
        if (boundCommands.has(cmd.className) || boundCommands.has(cmd.name)) continue;
        const cmdFile = (cmd.file ?? mod.file).replaceAll("\\", "/").replace(/^\.\//, "");
        const parsed = parsedFiles.find((item) => item.file === cmdFile);
        let usedInCode = false;
        if (parsed) {
          let declStart = -1;
          let declEnd = -1;
          const findDecl = (node: ts.Node): void => {
            if (ts.isClassDeclaration(node) && node.name?.text === cmd.className) {
              declStart = node.pos;
              declEnd = node.end;
              return;
            }
            ts.forEachChild(node, findDecl);
          };
          findDecl(parsed.ast);
          if (declStart >= 0) {
            usedInCode = hasExternalIdentifierReference(parsedFiles, cmd.className, cmdFile, declStart, declEnd);
          }
        } else {
          // Command lives outside collected rootDir sourceFiles; avoid false positive.
          usedInCode = true;
        }
        if (!usedInCode) {
          const meta = SLICE_HYGIENE_DIAGNOSTIC_CODES["hygiene-dead-command"];
          diagnostics.push({
            severity,
            code: "hygiene-dead-command",
            errorCode: meta.code,
            docsUrl: meta.docsUrl,
            file: cmd.file ?? mod.file,
            line: mod.line,
            message: `@Command "${cmd.className}" (${cmd.name}) in module "${mod.name}" is not bound to any route, feature transition, or caller.`,
            suggestion: "Bind it to a controller route/worker entrypoint, or remove unused dead commands after refactoring.",
          });
        }
      }
    }

    for (const entry of parsedFiles) {
      const scanUnregistered = (node: ts.Node): void => {
        if (ts.isClassDeclaration(node) && node.name && decoratorNames(node).includes("Command")) {
          const className = node.name.text;
          if (
            !registeredCommandClasses.has(className)
            && !hasExternalIdentifierReference(parsedFiles, className, entry.file, node.pos, node.end)
          ) {
            const meta = SLICE_HYGIENE_DIAGNOSTIC_CODES["hygiene-dead-command"];
            const line = entry.ast.getLineAndCharacterOfPosition(node.getStart(entry.ast)).line + 1;
            diagnostics.push({
              severity,
              code: "hygiene-dead-command",
              errorCode: meta.code,
              docsUrl: meta.docsUrl,
              file: entry.file,
              line,
              message: `@Command "${className}" in "${entry.file}" is not registered in any @Module or referenced by any caller.`,
              suggestion: "Register it in a @Module and bind it to a route/worker, or delete the unused command file.",
              fix: {
                type: "remove_unused_command",
                targetFile: entry.file,
                command: className,
              },
            });
          }
        }
        ts.forEachChild(node, scanUnregistered);
      };
      scanUnregistered(entry.ast);
    }
  }

  return diagnostics;
}

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { parseZModelIr } from "@supacloud/db";
import * as ts from "@supacloud/db/typescript";
import type { DiagnosticFix } from "./types";

const PROJECT_CONFIG_FILENAMES = new Set([
  "supacloud.config.ts",
  "supacloud.config.mts",
  "supacloud.config.js",
  "supacloud.config.mjs",
]);

export interface ApplyDiagnosticFixOptions {
  rootDir?: string;
  /** Preview by default; set false to write. */
  dryRun?: boolean;
  permission?: string;
  /** Reject an editor action when its previewed source has changed. */
  expectedSourceHash?: string;
}

export interface AppliedDiagnosticFix {
  file: string;
  changed: boolean;
  content: string;
  sourceHash: string;
}

export async function applyDiagnosticFix(
  fix: DiagnosticFix,
  options: ApplyDiagnosticFixOptions = {},
): Promise<AppliedDiagnosticFix> {
  if (!fix || typeof fix.targetFile !== "string") throw new Error("Invalid DiagnosticFix");
  const baseRoot = await realpath(options.rootDir ?? process.cwd());
  const root =
    (PROJECT_CONFIG_FILENAMES.has(fix.targetFile) || fix.targetFile.endsWith(".zmodel"))
    && !existsSync(resolve(baseRoot, fix.targetFile))
    && existsSync(resolve(dirname(baseRoot), fix.targetFile))
      ? await realpath(dirname(baseRoot))
      : baseRoot;
  const file = resolve(root, fix.targetFile);
  const stat = await lstat(file);
  const resolved = await realpath(file);
  const relativePath = relative(root, resolved);
  if (stat.isSymbolicLink() || !stat.isFile() || isAbsolute(relativePath) ||
    relativePath === ".." || relativePath.startsWith(`..${sep}`)) {
    throw new Error("Fix target must be a regular file inside rootDir");
  }
  const original = await readFile(file, "utf8");
  const sourceHash = createHash("sha256").update(original).digest("hex");
  if (options.expectedSourceHash !== undefined && options.expectedSourceHash !== sourceHash) {
    throw new Error("Fix source changed since preview; analyze the project again");
  }
  const shouldParseTs = !(
    fix.type === "add_zmodel_composite_index"
    || ((fix.type === "replace_client_service_role_env" || fix.type === "narrow_client_select_columns")
      && !/\.(?:ts|mts|cts|tsx|js|mjs|cjs|jsx)$/.test(file))
  );
  let source = shouldParseTs ? await parse(file, original) : undefined;
  let content: string;

  switch (fix.type) {
    case "set_command_mode": {
      if ((fix.property !== "transaction" && fix.property !== "idempotency") ||
        (fix.value !== "required" && fix.value !== "none")) {
        throw new Error("Command mode fix requires an explicit property and policy value");
      }
      const tsSource = source!;
      const object = decoratorObject(findClass(tsSource, fix.command), "Command");
      const current = property(object, fix.property);
      if (!current || current.initializer.getText(tsSource) !== fix.expectedExpression) {
        throw new Error("Command mode changed since diagnosis; analyze the project again");
      }
      content = (await replaceProperty(tsSource, object, fix.property, ts.factory.createStringLiteral(fix.value, ts.TokenFlags.None)));
      break;
    }
    case "add_module_import": {
      if (!fix.importPath || !fix.symbol) throw new Error("Module fix requires importPath and symbol");
      identifier(fix.symbol);
      const withImport = (await importSymbol(source!, fix.importPath, fix.symbol));
      const importedSource = await parse(file, withImport);
      source = importedSource;
      const object = unique(
        moduleObjects(source).filter((candidate) =>
          !fix.targetModule || stringProperty(candidate, "name") === fix.targetModule),
        "target module",
      );
      const imports = property(object, "imports");
      if (imports && !ts.isArrayLiteralExpression(imports.initializer)) {
        throw new Error("Module imports must be a static array");
      }
      const values = imports && ts.isArrayLiteralExpression(imports.initializer)
        ? imports.initializer.elements
        : [];
      if (values.some(ts.isSpreadElement)) throw new Error("Module imports cannot contain spread elements");
      content = values.some((value) => ts.isIdentifier(value) && value.text === fix.symbol)
        ? withImport
        : (await replaceProperty(source, object, "imports", ts.factory.createArrayLiteralExpression([
          ...values,
          ts.factory.createIdentifier(fix.symbol),
        ])));
      break;
    }
    case "add_command_permission": {
      const permission = options.permission ?? fix.permission;
      if (!permission?.trim()) {
        throw new Error("Permission fix requires an explicit permission; privileges are never inferred");
      }
      const tsSource = source!;
      const command = findClass(tsSource, fix.command);
      const object = decoratorObject(command, "Command");
      const current = property(object, "permission");
      if (current && (!ts.isStringLiteral(current.initializer) || current.initializer.text !== permission)) {
        throw new Error("Command permission already exists with a different value");
      }
      content = current ? original : (await replaceProperty(tsSource, object, "permission", ts.factory.createStringLiteral(permission, ts.TokenFlags.None)));
      break;
    }
    case "add_route_parameter_binding": {
      const tsSource = source!;
      const controller = findClass(tsSource, fix.controller);
      const method = unique(controller.members.filter((member): member is ts.MethodDeclaration =>
        ts.isMethodDeclaration(member) && nameOf(member.name) === fix.route), "route handler");
      const parameter = unique(method.parameters.filter((candidate) =>
        ts.isIdentifier(candidate.name) && candidate.name.text === fix.parameter), "same-named route parameter");
      const binding = fix.binding === "param" ? "Param" : fix.binding === "query" ? "Query" : undefined;
      if (!binding) throw new Error("Invalid route binding");
      const decorators = ts.getDecorators(parameter) ?? [];
      if (decorators.length > 0) throw new Error("Parameter already has a decorator");
      const framework = unique(tsSource.statements.filter((statement) =>
        ts.isImportDeclaration(statement) &&
        statement.importClause?.namedBindings &&
        ts.isNamedImports(statement.importClause.namedBindings) &&
        statement.importClause.namedBindings.elements.some((element) =>
          ["Controller", "Get", "Post", "Put", "Patch", "Delete", "Head", "Options"].includes(element.name.text)),
      ), "framework import");
      if (!ts.isImportDeclaration(framework) || !ts.isStringLiteral(framework.moduleSpecifier)) {
        throw new Error("Framework import must be static");
      }
      const edited = original.slice(0, parameter.getStart(tsSource)) +
        `@${binding}(${JSON.stringify(fix.parameter)}) ` +
        original.slice(parameter.getStart(tsSource));
      const editedSource = await parse(file, edited);
      content = await importSymbol(editedSource, framework.moduleSpecifier.text, binding);
      break;
    }
    case "remove_unused_command": {
      identifier(fix.command);
      const tsSource = source!;
      const commandClass = findClass(tsSource, fix.command);
      decoratorObject(commandClass, "Command");
      const declStart = commandClass.getStart(tsSource);
      const declEnd = commandClass.end;
      let externalRef = false;
      const checkRefs = (node: ts.Node): void => {
        if (externalRef) return;
        if (node.pos >= commandClass.pos && node.end <= commandClass.end) return;
        if (ts.isIdentifier(node) && node.text === fix.command) {
          externalRef = true;
          return;
        }
        ts.forEachChild(node, checkRefs);
      };
      checkRefs(tsSource);
      if (externalRef) {
        throw new Error(`Command '${fix.command}' is still referenced inside '${fix.targetFile}'`);
      }
      const lineStart = original.lastIndexOf("\n", declStart - 1);
      const sliceFrom = lineStart === -1 ? 0 : lineStart + 1;
      const before = original.slice(0, sliceFrom);
      const after = original.slice(declEnd).replace(/^(?:[ \t]*\r?\n){1,2}/, "");
      content = `${before}${after}`;
      break;
    }
    case "remove_obsolete_skip_aspect": {
      const edits: Array<{ readonly start: number; readonly end: number; readonly replacement: string }> = [];
      const tsSource = source!;
      const visitSkipProps = (node: ts.Node): void => {
        if (
          ts.isPropertyAssignment(node)
          && nameOf(node.name) === "skipAspects"
          && ts.isArrayLiteralExpression(node.initializer)
        ) {
          const kept: string[] = [];
          let matchedAny = false;
          for (const elem of node.initializer.elements) {
            if (ts.isObjectLiteralExpression(elem)) {
              const nameProp = property(elem, "name");
              const aspectName = nameProp && ts.isStringLiteral(nameProp.initializer) ? nameProp.initializer.text : undefined;
              if (aspectName === fix.aspect) {
                matchedAny = true;
                continue;
              }
            }
            kept.push(elem.getText(tsSource));
          }
          if (matchedAny) {
            edits.push(removeOrUpdateObjectArrayProperty(original, tsSource, node, node.initializer, kept));
          }
        }
        ts.forEachChild(node, visitSkipProps);
      };
      visitSkipProps(tsSource);
      let nextText = original;
      for (const edit of edits.sort((a, b) => b.start - a.start)) {
        nextText = nextText.slice(0, edit.start) + edit.replacement + nextText.slice(edit.end);
      }
      content = nextText;
      break;
    }
    case "remove_aspect_policy": {
      if (typeof fix.policyId !== "string" || !fix.policyId.trim()) {
        throw new Error("Aspect policy fix requires a non-empty policyId");
      }
      const tsSource = source!;
      const aspectPoliciesProps: ts.PropertyAssignment[] = [];
      const visitAspectPolicies = (node: ts.Node): void => {
        if (ts.isObjectLiteralExpression(node)) {
          for (const member of node.properties) {
            if (ts.isSpreadAssignment(member) || nameOf(member.name) !== "aspectPolicies") continue;
            if (!ts.isPropertyAssignment(member)) {
              throw new Error("aspectPolicies must be a static property assignment");
            }
            aspectPoliciesProps.push(member);
          }
        }
        ts.forEachChild(node, visitAspectPolicies);
      };
      visitAspectPolicies(tsSource);
      const prop = unique(aspectPoliciesProps, "aspectPolicies property");
      if (!ts.isArrayLiteralExpression(prop.initializer)) {
        throw new Error("aspectPolicies must be a static array");
      }
      const kept: string[] = [];
      let matchCount = 0;
      for (const elem of prop.initializer.elements) {
        if (!ts.isObjectLiteralExpression(elem)) {
          throw new Error("aspectPolicies entries must be static object literals");
        }
        const policyId = stringProperty(elem, "id");
        if (policyId === undefined) {
          throw new Error("Each aspectPolicies entry requires a static string 'id'");
        }
        if (policyId === fix.policyId) {
          matchCount += 1;
          continue;
        }
        kept.push(elem.getText(tsSource));
      }
      if (matchCount === 0) {
        throw new Error(`Aspect policy '${fix.policyId}' was not found in aspectPolicies`);
      }
      if (matchCount > 1) {
        throw new Error(`Duplicate aspect policy '${fix.policyId}' in aspectPolicies`);
      }
      const edit = removeOrUpdateObjectArrayProperty(original, tsSource, prop, prop.initializer, kept);
      content = original.slice(0, edit.start) + edit.replacement + original.slice(edit.end);
      break;
    }
    case "remove_fabric_weave_rule": {
      const policyId = fix.policyId?.trim();
      const fabricId = fix.fabricId?.trim();
      if (!policyId || !fabricId) {
        throw new Error("Fabric weave fix requires non-empty policyId and fabricId");
      }
      const tsSource = source!;
      if (fabricId.startsWith("module:") || fabricId.startsWith("transitive-module:")) {
        const prefix = fabricId.startsWith("transitive-module:") ? "transitive-module:" : "module:";
        const targetModName = fix.targetModule?.trim() || fabricId.slice(prefix.length);
        const targetEntry = unique(
          namedModuleEntries(tsSource).filter(
            (entry) => entry.name === targetModName || entry.symbolName === targetModName,
          ),
          `module '${targetModName}'`,
        );
        const fabricProp = property(targetEntry.object, "fabric");
        if (!fabricProp) {
          throw new Error(`Module '${targetModName}' does not declare a static fabric property`);
        }
        const resolvedFabric = resolveModuleFabricObject(tsSource, fabricProp.initializer);
        const weaveProp = property(resolvedFabric.object, "weave");
        if (!weaveProp || !ts.isArrayLiteralExpression(weaveProp.initializer)) {
          throw new Error(`Module '${targetModName}' fabric.weave must be a static array`);
        }
        const baseFabricId = fabricId.startsWith("transitive-module:")
          ? `module:${fabricId.slice("transitive-module:".length)}`
          : fabricId;
        const { kept, matchCount } = filterWeaveArrayElements(
          tsSource,
          weaveProp.initializer,
          baseFabricId,
          policyId,
        );
        if (matchCount === 0) {
          throw new Error(`Fabric weave rule '${policyId}' was not found in module '${targetModName}' fabric`);
        }
        if (matchCount > 1) {
          throw new Error(`Duplicate fabric weave rule '${policyId}' in module '${targetModName}' fabric`);
        }
        const hasOtherSections = Boolean(
          property(resolvedFabric.object, "importers") || property(resolvedFabric.object, "verify"),
        );
        if (kept.length === 0 && !hasOtherSections) {
          if (!resolvedFabric.inline) {
            throw new Error(
              `Module '${targetModName}' standalone fabric constant cannot be left empty without importers or verify`,
            );
          }
          const propEdit = removeObjectProperty(original, tsSource, fabricProp);
          content = original.slice(0, propEdit.start) + propEdit.replacement + original.slice(propEdit.end);
        } else {
          const edit = removeOrUpdateObjectArrayProperty(
            original,
            tsSource,
            weaveProp,
            weaveProp.initializer,
            kept,
          );
          content = original.slice(0, edit.start) + edit.replacement + original.slice(edit.end);
        }
      } else if (fabricId.startsWith("controller:")) {
        const targetCtrlName = fix.targetController?.trim() || fabricId.slice("controller:".length).split(".")[1];
        if (!targetCtrlName) {
          throw new Error("Controller fabric weave fix requires targetController");
        }
        const ctrlCls = findClass(tsSource, targetCtrlName);
        const ctrlDec = unique(
          (ts.getDecorators(ctrlCls) ?? []).filter(
            (item) => ts.isCallExpression(item.expression) && item.expression.expression.getText(tsSource) === "Controller",
          ),
          "@Controller decorator",
        );
        const ctrlCall = ts.isCallExpression(ctrlDec.expression) ? ctrlDec.expression : undefined;
        const ctrlObj =
          ctrlCall?.arguments[1] && ts.isObjectLiteralExpression(ctrlCall.arguments[1])
            ? ctrlCall.arguments[1]
            : ctrlCall?.arguments[0] && ts.isObjectLiteralExpression(ctrlCall.arguments[0])
              ? ctrlCall.arguments[0]
              : undefined;
        if (!ctrlObj) {
          throw new Error(`@Controller on '${targetCtrlName}' has no options object`);
        }
        const fabricProp = property(ctrlObj, "fabric");
        if (!fabricProp) {
          throw new Error(`Controller '${targetCtrlName}' does not declare a static fabric property`);
        }
        const resolvedFabric = resolveModuleFabricObject(tsSource, fabricProp.initializer);
        const weaveProp = property(resolvedFabric.object, "weave");
        if (!weaveProp || !ts.isArrayLiteralExpression(weaveProp.initializer)) {
          throw new Error(`Controller '${targetCtrlName}' fabric.weave must be a static array`);
        }
        const { kept, matchCount } = filterWeaveArrayElements(
          tsSource,
          weaveProp.initializer,
          fabricId,
          policyId,
        );
        if (matchCount === 0) {
          throw new Error(`Fabric weave rule '${policyId}' was not found in controller '${targetCtrlName}' fabric`);
        }
        if (matchCount > 1) {
          throw new Error(`Duplicate fabric weave rule '${policyId}' in controller '${targetCtrlName}' fabric`);
        }
        const hasOtherSections = Boolean(property(resolvedFabric.object, "verify"));
        if (kept.length === 0 && !hasOtherSections) {
          if (!resolvedFabric.inline) {
            throw new Error(
              `Controller '${targetCtrlName}' standalone fabric constant cannot be left empty without verify`,
            );
          }
          const propEdit = removeObjectProperty(original, tsSource, fabricProp);
          content = original.slice(0, propEdit.start) + propEdit.replacement + original.slice(propEdit.end);
        } else {
          const edit = removeOrUpdateObjectArrayProperty(
            original,
            tsSource,
            weaveProp,
            weaveProp.initializer,
            kept,
          );
          content = original.slice(0, edit.start) + edit.replacement + original.slice(edit.end);
        }
      } else {
        const fabricsProps: ts.PropertyAssignment[] = [];
        const visitFabrics = (node: ts.Node): void => {
          if (ts.isObjectLiteralExpression(node)) {
            for (const member of node.properties) {
              if (ts.isSpreadAssignment(member) || nameOf(member.name) !== "fabrics") continue;
              if (!ts.isPropertyAssignment(member)) {
                throw new Error("fabrics must be a static property assignment");
              }
              fabricsProps.push(member);
            }
          }
          ts.forEachChild(node, visitFabrics);
        };
        visitFabrics(tsSource);
        const fabricsProp = unique(fabricsProps, "fabrics property");
        if (!ts.isArrayLiteralExpression(fabricsProp.initializer)) {
          throw new Error("fabrics must be a static array");
        }
        let targetFabricObj: ts.ObjectLiteralExpression | undefined;
        let fabricMatchCount = 0;
        const otherFabricTexts: string[] = [];
        for (const elem of fabricsProp.initializer.elements) {
          if (!ts.isObjectLiteralExpression(elem)) {
            throw new Error("fabrics entries must be static object literals");
          }
          const id = stringProperty(elem, "id")?.trim();
          if (!id) {
            throw new Error("Each fabrics entry requires a static string 'id'");
          }
          if (id === fabricId) {
            fabricMatchCount += 1;
            targetFabricObj = elem;
          } else {
            otherFabricTexts.push(elem.getText(tsSource));
          }
        }
        if (fabricMatchCount === 0 || !targetFabricObj) {
          throw new Error(`Fabric '${fabricId}' was not found in fabrics`);
        }
        if (fabricMatchCount > 1) {
          throw new Error(`Duplicate fabric '${fabricId}' in fabrics`);
        }
        const weaveProp = property(targetFabricObj, "weave");
        if (!weaveProp || !ts.isArrayLiteralExpression(weaveProp.initializer)) {
          throw new Error(`Fabric '${fabricId}' weave must be a static array`);
        }
        const baseFabricId = fabricId.startsWith("transitive-module:")
          ? `module:${fabricId.slice("transitive-module:".length)}`
          : fabricId;
        const { kept, matchCount } = filterWeaveArrayElements(
          tsSource,
          weaveProp.initializer,
          baseFabricId,
          policyId,
        );
        if (matchCount === 0) {
          throw new Error(`Fabric weave rule '${policyId}' was not found in fabric '${fabricId}'`);
        }
        if (matchCount > 1) {
          throw new Error(`Duplicate fabric weave rule '${policyId}' in fabric '${fabricId}'`);
        }
        const hasVerify = Boolean(property(targetFabricObj, "verify"));
        if (kept.length === 0 && !hasVerify) {
          const outerEdit = removeOrUpdateObjectArrayProperty(
            original,
            tsSource,
            fabricsProp,
            fabricsProp.initializer,
            otherFabricTexts,
          );
          content = original.slice(0, outerEdit.start) + outerEdit.replacement + original.slice(outerEdit.end);
        } else {
          const innerEdit = removeOrUpdateObjectArrayProperty(
            original,
            tsSource,
            weaveProp,
            weaveProp.initializer,
            kept,
          );
          content = original.slice(0, innerEdit.start) + innerEdit.replacement + original.slice(innerEdit.end);
        }
      }
      break;
    }
    case "remove_module_import": {
      const targetModule = fix.targetModule?.trim();
      const importedModule = fix.importedModule?.trim();
      const importedSymbol = fix.importedSymbol?.trim();
      if (!targetModule || !importedModule) {
        throw new Error("remove_module_import requires non-empty targetModule and importedModule");
      }
      const tsSource = source!;
      const targetEntry = unique(
        namedModuleEntries(tsSource).filter(
          (entry) => entry.name === targetModule || entry.symbolName === targetModule,
        ),
        `module '${targetModule}'`,
      );
      const importsProp = property(targetEntry.object, "imports");
      if (!importsProp || !ts.isArrayLiteralExpression(importsProp.initializer)) {
        throw new Error(`Module '${targetModule}' imports must be a static array`);
      }
      if (importsProp.initializer.elements.some(ts.isSpreadElement)) {
        throw new Error("Module imports cannot contain spread elements");
      }
      const matchesTargetImport = (expr: ts.Expression): boolean => {
        if (ts.isIdentifier(expr)) {
          return expr.text === importedSymbol || expr.text === importedModule;
        }
        if (ts.isStringLiteral(expr)) {
          return expr.text === importedModule || (importedSymbol !== undefined && expr.text === importedSymbol);
        }
        if (
          ts.isCallExpression(expr)
          && expr.expression.getText(tsSource) === "forwardRef"
          && expr.arguments[0]
          && ts.isArrowFunction(expr.arguments[0])
        ) {
          const body = expr.arguments[0].body;
          if (ts.isIdentifier(body)) {
            return body.text === importedSymbol || body.text === importedModule;
          }
        }
        return false;
      };
      const kept: string[] = [];
      let removedCount = 0;
      for (const elem of importsProp.initializer.elements) {
        if (matchesTargetImport(elem)) {
          removedCount += 1;
          continue;
        }
        kept.push(elem.getText(tsSource));
      }
      if (removedCount === 0) {
        throw new Error(
          `Import '${importedSymbol ?? importedModule}' was not found in module '${targetModule}' imports`,
        );
      }
      const edit = removeOrUpdateObjectArrayProperty(
        original,
        tsSource,
        importsProp,
        importsProp.initializer,
        kept,
      );
      content = original.slice(0, edit.start) + edit.replacement + original.slice(edit.end);
      break;
    }
    case "reorder_explicit_aspects":
    case "remove_explicit_aspect": {
      const tsSource = source!;
      const cls = findClass(tsSource, fix.ownerClass);
      const findAspectsProp = (): ts.PropertyAssignment => {
        if (fix.ownerKind === "module" || fix.ownerKind === "command" || fix.ownerKind === "job") {
          const decName = fix.ownerKind === "module" ? "Module" : fix.ownerKind === "command" ? "Command" : "Job";
          const obj = decoratorObject(cls, decName);
          const prop = property(obj, "aspects");
          if (!prop) {
            throw new Error(`@${decName} on '${fix.ownerClass}' has no explicit aspects property`);
          }
          return prop;
        }
        if (!fix.routeHandler?.trim()) {
          throw new Error("Route aspect quickfix requires routeHandler");
        }
        const method = unique(
          cls.members.filter((m): m is ts.MethodDeclaration => ts.isMethodDeclaration(m) && nameOf(m.name) === fix.routeHandler),
          `route handler '${fix.routeHandler}'`,
        );
        const routeDecs = (ts.getDecorators(method) ?? []).filter(
          (d) =>
            ts.isCallExpression(d.expression)
            && ["Get", "Post", "Put", "Patch", "Delete", "Head", "Options", "Sse", "Ndjson"].includes(
              d.expression.expression.getText(tsSource),
            ),
        );
        const routeDec = unique(routeDecs, `route decorator on '${fix.ownerClass}.${fix.routeHandler}'`);
        if (!ts.isCallExpression(routeDec.expression)) {
          throw new Error("Route decorator must be a call expression");
        }
        const optsObj =
          routeDec.expression.arguments[1] && ts.isObjectLiteralExpression(routeDec.expression.arguments[1])
            ? routeDec.expression.arguments[1]
            : routeDec.expression.arguments[0] && ts.isObjectLiteralExpression(routeDec.expression.arguments[0])
              ? routeDec.expression.arguments[0]
              : undefined;
        if (!optsObj) {
          throw new Error(`Route '${fix.ownerClass}.${fix.routeHandler}' options object not found`);
        }
        const prop = property(optsObj, "aspects");
        if (!prop) {
          throw new Error(`Route '${fix.ownerClass}.${fix.routeHandler}' has no explicit aspects property`);
        }
        return prop;
      };

      const aspectsProp = findAspectsProp();
      if (!ts.isArrayLiteralExpression(aspectsProp.initializer)) {
        throw new Error("Explicit aspects property must be a static array literal");
      }
      const elemName = (el: ts.Expression): string => {
        if (ts.isIdentifier(el)) return el.text;
        if (ts.isCallExpression(el) && ts.isIdentifier(el.expression)) return el.expression.text;
        return el.getText(tsSource).trim();
      };
      const arr = aspectsProp.initializer;
      if (fix.type === "reorder_explicit_aspects") {
        const elems = [...arr.elements];
        const byName = new Map<string, ts.Expression[]>();
        for (const el of elems) {
          const k = elemName(el);
          byName.set(k, [...(byName.get(k) ?? []), el]);
        }
        const used = new Set<ts.Expression>();
        const orderedText: string[] = [];
        for (const desired of fix.expectedOrder) {
          const list = byName.get(desired);
          if (!list || list.length === 0) continue;
          const nextEl = list.shift()!;
          used.add(nextEl);
          orderedText.push(nextEl.getText(tsSource));
        }
        for (const el of elems) {
          if (!used.has(el)) orderedText.push(el.getText(tsSource));
        }
        const replacement = `[${orderedText.join(", ")}]`;
        content = original.slice(0, arr.getStart(tsSource)) + replacement + original.slice(arr.end);
      } else {
        const kept: string[] = [];
        let removedCount = 0;
        for (const el of arr.elements) {
          if (elemName(el) === fix.aspect) {
            removedCount += 1;
            continue;
          }
          kept.push(el.getText(tsSource));
        }
        if (removedCount === 0) {
          throw new Error(`Aspect '${fix.aspect}' was not found in explicit aspects on '${fix.ownerClass}'`);
        }
        const edit = removeOrUpdateObjectArrayProperty(original, tsSource, aspectsProp, arr, kept);
        content = original.slice(0, edit.start) + edit.replacement + original.slice(edit.end);
      }
      break;
    }
    case "allow_experimental_dependency": {
      const targetMod = fix.targetModule?.trim();
      const dependency = fix.dependency?.trim();
      if (!targetMod || !dependency) {
        throw new Error("allow_experimental_dependency requires non-empty targetModule and dependency");
      }
      const tsSource = await parse(file, original);
      const entries = namedModuleEntries(tsSource);
      const matched = entries.filter((e) => e.name === targetMod || e.symbolName === targetMod);
      if (matched.length !== 1) {
        throw new Error(`Expected exactly one module declaration matching '${targetMod}', found ${matched.length}`);
      }
      const obj = matched[0]!.object;
      const allowProp = property(obj, "allowExperimental");
      if (allowProp) {
        if (!ts.isArrayLiteralExpression(allowProp.initializer)) {
          throw new Error("allowExperimental must be a static string array literal");
        }
        const existingValues = allowProp.initializer.elements.map((el) =>
          ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el) ? el.text : undefined);
        if (existingValues.includes("*") || existingValues.includes(dependency)) {
          content = original;
          break;
        }
        const updatedArray = ts.factory.createArrayLiteralExpression([
          ...allowProp.initializer.elements,
          ts.factory.createStringLiteral(dependency, ts.TokenFlags.None),
        ], false);
        content = await replaceProperty(tsSource, obj, "allowExperimental", updatedArray);
      } else {
        const createdArray = ts.factory.createArrayLiteralExpression([ts.factory.createStringLiteral(dependency, ts.TokenFlags.None)], false);
        content = await replaceProperty(tsSource, obj, "allowExperimental", createdArray);
      }
      break;
    }
    case "replace_client_service_role_env": {
      content = original.replace(/\bSUPABASE_SERVICE_ROLE_KEY\b/g, "SUPABASE_ANON_KEY");
      break;
    }
    case "remove_escape_hatch_comment": {
      content = original
        .replace(/^[ \t]*\/\/\s*@(?:ts-ignore|ts-expect-error|ts-nocheck)\b[^\n]*\r?\n?/gm, "")
        .replace(/^[ \t]*\/\/\s*eslint-disable(?:-next-line)?\b[^\n]*\r?\n?/gm, "")
        .replace(/^[ \t]*\/\*\s*eslint-disable[\s\S]*?\*\/[ \t]*\r?\n?/gm, "")
        .replace(/[ \t]*\/\/\s*@(?:ts-ignore|ts-expect-error|ts-nocheck)\b[^\n]*/g, "")
        .replace(/[ \t]*\/\/\s*eslint-disable(?:-next-line)?\b[^\n]*/g, "")
        .replace(/[ \t]*\/\*\s*eslint-disable[\s\S]*?\*\//g, "");
      break;
    }
    case "remove_diagnostic_suppression": {
      const tsSource = source!;
      const targetCode = fix.code.trim();
      if (!targetCode) {
        throw new Error("remove_diagnostic_suppression requires non-empty code");
      }
      const findSuppressProp = (): ts.PropertyAssignment => {
        if (fix.ownerKind === "module") {
          const modKey = (fix.ownerClass ?? fix.ownerName)?.trim();
          if (!modKey) {
            throw new Error("remove_diagnostic_suppression for module requires ownerClass or ownerName");
          }
          const matched = unique(
            namedModuleEntries(tsSource).filter(
              (e) =>
                e.name === fix.ownerClass
                || e.symbolName === fix.ownerClass
                || (fix.ownerName !== undefined && (e.name === fix.ownerName || e.symbolName === fix.ownerName)),
            ),
            `module '${modKey}'`,
          );
          const prop = property(matched.object, "suppressDiagnostics");
          if (!prop) throw new Error(`Module '${modKey}' has no suppressDiagnostics property`);
          return prop;
        }
        const clsName = fix.ownerClass?.trim();
        if (!clsName) {
          throw new Error("remove_diagnostic_suppression requires ownerClass");
        }
        const cls = findClass(tsSource, clsName);
        if (fix.ownerKind === "controller") {
          const ctrlDec = unique(
            (ts.getDecorators(cls) ?? []).filter(
              (d) => ts.isCallExpression(d.expression) && d.expression.expression.getText(tsSource) === "Controller",
            ),
            "@Controller decorator",
          );
          const call = ts.isCallExpression(ctrlDec.expression) ? ctrlDec.expression : undefined;
          const optsObj =
            call?.arguments[1] && ts.isObjectLiteralExpression(call.arguments[1])
              ? call.arguments[1]
              : call?.arguments[0] && ts.isObjectLiteralExpression(call.arguments[0])
                ? call.arguments[0]
                : undefined;
          if (!optsObj) throw new Error(`@Controller on '${clsName}' has no options object`);
          const prop = property(optsObj, "suppressDiagnostics");
          if (!prop) throw new Error(`@Controller on '${clsName}' has no suppressDiagnostics property`);
          return prop;
        }
        if (fix.ownerKind === "command" || fix.ownerKind === "job") {
          const decName = fix.ownerKind === "command" ? "Command" : "Job";
          const obj = decoratorObject(cls, decName);
          const prop = property(obj, "suppressDiagnostics");
          if (!prop) throw new Error(`@${decName} on '${clsName}' has no suppressDiagnostics property`);
          return prop;
        }
        if (!fix.routeHandler?.trim()) {
          throw new Error("Route diagnostic suppression quickfix requires routeHandler");
        }
        const method = unique(
          cls.members.filter((m): m is ts.MethodDeclaration => ts.isMethodDeclaration(m) && nameOf(m.name) === fix.routeHandler),
          `route handler '${fix.routeHandler}'`,
        );
        const routeDec = unique(
          (ts.getDecorators(method) ?? []).filter(
            (d) =>
              ts.isCallExpression(d.expression)
              && ["Get", "Post", "Put", "Patch", "Delete", "Head", "Options", "Sse", "Ndjson"].includes(
                d.expression.expression.getText(tsSource),
              ),
          ),
          `route decorator on '${fix.ownerClass}.${fix.routeHandler}'`,
        );
        const call = ts.isCallExpression(routeDec.expression) ? routeDec.expression : undefined;
        const optsObj =
          call?.arguments[1] && ts.isObjectLiteralExpression(call.arguments[1])
            ? call.arguments[1]
            : call?.arguments[0] && ts.isObjectLiteralExpression(call.arguments[0])
              ? call.arguments[0]
              : undefined;
        if (!optsObj) throw new Error(`Route '${fix.ownerClass}.${fix.routeHandler}' options object not found`);
        const prop = property(optsObj, "suppressDiagnostics");
        if (!prop) throw new Error(`Route '${fix.ownerClass}.${fix.routeHandler}' has no suppressDiagnostics property`);
        return prop;
      };

      const suppressProp = findSuppressProp();
      if (!ts.isArrayLiteralExpression(suppressProp.initializer)) {
        throw new Error("suppressDiagnostics must be a static array literal");
      }
      const normCode = (raw: string): string => (/^sc\d{4}$/i.test(raw) ? raw.toUpperCase() : raw);
      const targetNorm = normCode(targetCode);
      const expectedTarget = fix.target;
      const kept: string[] = [];
      let removed = 0;
      for (const el of suppressProp.initializer.elements) {
        if (ts.isObjectLiteralExpression(el)) {
          const c = stringProperty(el, "code")?.trim();
          const elTarget = stringProperty(el, "target");
          const targetMatches = expectedTarget === undefined ? true : elTarget === expectedTarget;
          if (c && normCode(c) === targetNorm && targetMatches) {
            removed += 1;
            continue;
          }
        }
        kept.push(el.getText(tsSource));
      }
      if (removed === 0) {
        throw new Error(`Diagnostic suppression '${targetCode}' was not found on '${fix.ownerClass}'`);
      }
      const edit = removeOrUpdateObjectArrayProperty(original, tsSource, suppressProp, suppressProp.initializer, kept);
      content = original.slice(0, edit.start) + edit.replacement + original.slice(edit.end);
      break;
    }
    case "narrow_client_select_columns": {
      const table = fix.table?.trim();
      const columns = fix.columns?.map((c) => c.trim()).filter((c) => c.length > 0) ?? [];
      if (!table || columns.length === 0) {
        throw new Error("narrow_client_select_columns requires non-empty table and safe columns");
      }
      const escapedTable = table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const chainSelectRegex = new RegExp(
        `(\\.from\\(\\s*["']${escapedTable}["']\\s*\\)[\\s\\S]{0,280}?\\.select\\()\\s*(?:(["'])\\s*\\*\\s*\\2)?\\s*\\)`,
        "g",
      );
      const colListLiteral = JSON.stringify(columns.join(", "));
      content = original.replace(chainSelectRegex, `$1${colListLiteral})`);
      break;
    }
    case "replace_legacy_aot_import": {
      const tsSource = source!;
      const targetStmt = tsSource.statements.find((stmt): stmt is ts.ImportDeclaration => {
        if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) return false;
        const stmtLine = tsSource.getLineAndCharacterOfPosition(stmt.getStart(tsSource)).line + 1;
        return stmtLine === fix.line && stmt.moduleSpecifier.text === fix.specifier;
      });
      if (!targetStmt) {
        throw new Error(`Import '${fix.specifier}' at line ${String(fix.line)} was not found`);
      }
      const start = targetStmt.getStart(tsSource);
      let end = targetStmt.end;
      if (fix.autofixKind === "strip-dotenv-config") {
        if (targetStmt.importClause || fix.specifier !== "dotenv/config") {
          throw new Error("strip-dotenv-config requires a side-effect-only import of 'dotenv/config'");
        }
        const lineStart = original.lastIndexOf("\n", start - 1);
        const sliceStart = lineStart === -1 ? 0 : lineStart + 1;
        const trailingNewline = original.slice(end).startsWith("\r\n")
          ? 2
          : original.slice(end).startsWith("\n")
            ? 1
            : 0;
        content = `${original.slice(0, sliceStart)}${original.slice(end + trailingNewline)}`;
      } else if (fix.autofixKind === "uuid-v4-to-webcrypto") {
        const clause = targetStmt.importClause;
        if (
          !clause
          || clause.name
          || !clause.namedBindings
          || !ts.isNamedImports(clause.namedBindings)
          || clause.namedBindings.elements.length !== 1
        ) {
          throw new Error("uuid-v4-to-webcrypto requires a single named import of 'v4' from 'uuid'");
        }
        const spec = clause.namedBindings.elements[0]!;
        const importedName = spec.propertyName ? spec.propertyName.text : spec.name.text;
        const localId = spec.name.text;
        if (importedName !== "v4" || (fix.localIdentifier !== undefined && localId !== fix.localIdentifier)) {
          throw new Error("uuid import does not match expected single 'v4' binding");
        }
        identifier(localId);
        const replacement = localId === "randomUUID"
          ? 'import { randomUUID } from "node:crypto";'
          : `import { randomUUID as ${localId} } from "node:crypto";`;
        content = `${original.slice(0, start)}${replacement}${original.slice(end)}`;
      } else if (fix.autofixKind === "fetch-polyfill-to-globalthis") {
        const clause = targetStmt.importClause;
        if (!clause || !clause.name || clause.namedBindings) {
          throw new Error("fetch-polyfill-to-globalthis requires a default-only import");
        }
        const localId = clause.name.text;
        if (fix.localIdentifier !== undefined && localId !== fix.localIdentifier) {
          throw new Error(`fetch polyfill default import '${localId}' does not match '${fix.localIdentifier}'`);
        }
        identifier(localId);
        const replacement = `const ${localId} = globalThis.fetch;`;
        content = `${original.slice(0, start)}${replacement}${original.slice(end)}`;
      } else {
        throw new Error(`Unsupported replace_legacy_aot_import autofixKind '${String(fix.autofixKind)}'`);
      }
      break;
    }
    case "canonicalize_object_shape": {
      if (!Array.isArray(fix.canonicalKeys) || fix.canonicalKeys.length < 2) {
        throw new Error("canonicalize_object_shape requires at least two canonical keys");
      }
      const tsSource = source!;
      let targetObj: ts.ObjectLiteralExpression | undefined;
      const unwrapParens = (expr: ts.Expression): ts.Expression => {
        let cur = expr;
        while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
        return cur;
      };
      const findReturn = (node: ts.Node): void => {
        if (targetObj) return;
        if (ts.isReturnStatement(node) && node.expression) {
          const line = tsSource.getLineAndCharacterOfPosition(node.getStart(tsSource)).line + 1;
          if (line === fix.line) {
            const unwrapped = unwrapParens(node.expression);
            if (ts.isObjectLiteralExpression(unwrapped)) {
              targetObj = unwrapped;
              return;
            }
          }
        }
        ts.forEachChild(node, findReturn);
      };
      findReturn(tsSource);
      if (!targetObj) {
        throw new Error(`Return object literal at line ${String(fix.line)} was not found`);
      }
      const isPureAstValueExpr = (expr: ts.Expression): boolean => {
        if (
          ts.isIdentifier(expr)
          || ts.isNumericLiteral(expr)
          || ts.isStringLiteral(expr)
          || ts.isRegularExpressionLiteral(expr)
          || ts.isNoSubstitutionTemplateLiteral(expr)
          || expr.kind === ts.SyntaxKind.TrueKeyword
          || expr.kind === ts.SyntaxKind.FalseKeyword
          || expr.kind === ts.SyntaxKind.NullKeyword
          || expr.kind === ts.SyntaxKind.ThisKeyword
        ) {
          return true;
        }
        if (ts.isPrefixUnaryExpression(expr)) {
          return (
            (expr.operator === ts.SyntaxKind.PlusToken
              || expr.operator === ts.SyntaxKind.MinusToken
              || expr.operator === ts.SyntaxKind.ExclamationToken)
            && isPureAstValueExpr(expr.operand)
          );
        }
        if (ts.isPropertyAccessExpression(expr)) {
          return isPureAstValueExpr(expr.expression);
        }
        return false;
      };
      const propTextByKey = new Map<string, string>();
      for (const prop of targetObj.properties) {
        if (ts.isSpreadAssignment(prop)) {
          throw new Error("Cannot reorder object literal containing spread properties");
        }
        if (ts.isShorthandPropertyAssignment(prop)) {
          if (!ts.isIdentifier(prop.name)) {
            throw new Error("Cannot reorder shorthand object property without an identifier name");
          }
          propTextByKey.set(prop.name.text, prop.getText(tsSource));
        } else if (ts.isPropertyAssignment(prop)) {
          if (!ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name)) {
            throw new Error("Cannot reorder object literal with computed property names");
          }
          if (!isPureAstValueExpr(prop.initializer)) {
            throw new Error(`Cannot safely reorder property '${prop.name.text}' because its value expression may have side effects`);
          }
          propTextByKey.set(prop.name.text, prop.getText(tsSource));
        } else {
          throw new Error("Cannot reorder object literal containing methods or accessors");
        }
      }
      const expectedSet = new Set(fix.canonicalKeys);
      if (
        expectedSet.size !== propTextByKey.size
        || fix.canonicalKeys.some((k) => !propTextByKey.has(k))
      ) {
        throw new Error("Returned object literal keys no longer match canonicalKeys");
      }
      const reordered = fix.canonicalKeys.map((k) => propTextByKey.get(k)!);
      const rawText = targetObj.getText(tsSource);
      const multiline = rawText.includes("\n");
      const replacement = multiline
        ? `{\n${reordered.map((entry) => `  ${entry},`).join("\n")}\n}`
        : `{ ${reordered.join(", ")} }`;
      content = `${original.slice(0, targetObj.getStart(tsSource))}${replacement}${original.slice(targetObj.end)}`;
      break;
    }
    case "add_zmodel_composite_index": {
      const modelName = fix.modelName?.trim();
      const fields = (fix.fields ?? []).map((f) => f.trim()).filter(Boolean);
      if (!modelName || fields.length === 0) {
        throw new Error("add_zmodel_composite_index requires non-empty modelName and fields");
      }
      identifier(modelName);
      for (const f of fields) identifier(f);
      const ir = parseZModelIr(original);
      const irModel = ir.models.find((m) => m.modelName === modelName);
      if (!irModel) {
        throw new Error(`Model '${modelName}' was not found in '${fix.targetFile}'`);
      }
      for (const f of fields) {
        if (!irModel.fieldToColumn.has(f)) {
          throw new Error(`Field '${f}' was not found on ZModel '${modelName}'`);
        }
      }
      const targetCols = fields.map((f) => irModel.fieldToColumn.get(f)!);
      const alreadyIndexed = irModel.indexes.some(
        (idx) => idx.method === "btree" && idx.columns.length >= targetCols.length && targetCols.every((c, i) => idx.columns[i] === c),
      );
      if (alreadyIndexed) {
        content = original;
        break;
      }
      content = insertZModelBlockIndex(original, modelName, fields);
      parseZModelIr(content);
      break;
    }
    case "forward_abort_signal": {
      const tsSource = source!;
      const signalExpr = fix.signalExpr?.trim();
      if (!signalExpr || !fix.callText) {
        throw new Error("forward_abort_signal requires non-empty signalExpr and callText");
      }
      let targetCall: ts.CallExpression | undefined;
      const findCall = (n: ts.Node): void => {
        if (targetCall) return;
        if (
          ts.isCallExpression(n)
          && tsSource.getLineAndCharacterOfPosition(n.getStart(tsSource)).line + 1 === fix.line
          && n.getText(tsSource) === fix.callText
        ) {
          targetCall = n;
          return;
        }
        ts.forEachChild(n, findCall);
      };
      findCall(tsSource);
      if (!targetCall) {
        throw new Error(`Call expression matching '${fix.callText}' on line ${String(fix.line)} was not found`);
      }
      const propCode = fix.guaranteedDefined !== false
        ? `signal: ${signalExpr}`
        : `...(${signalExpr} ? { signal: ${signalExpr} } : {})`;
      if (fix.mode === "inject-options-prop") {
        const lastArg = targetCall.arguments[targetCall.arguments.length - 1];
        if (!lastArg || !ts.isObjectLiteralExpression(lastArg)) {
          throw new Error("Expected trailing object literal options argument for inject-options-prop");
        }
        if (lastArg.properties.length === 0) {
          content = `${original.slice(0, lastArg.getStart(tsSource))}{ ${propCode} }${original.slice(lastArg.end)}`;
        } else {
          const lastProp = lastArg.properties[lastArg.properties.length - 1]!;
          const between = original.slice(lastProp.end, lastArg.end - 1);
          const hasTrailingComma = between.includes(",");
          const insertAt = lastProp.end;
          const prefix = hasTrailingComma ? "" : ",";
          content = `${original.slice(0, insertAt)}${prefix} ${propCode}${original.slice(insertAt)}`;
        }
      } else {
        const closeParenIdx = targetCall.end - 1;
        if (original[closeParenIdx] !== ")") {
          throw new Error("Malformed call expression closing parenthesis");
        }
        const appended = fix.mode === "append-direct-arg" ? signalExpr : `{ ${propCode} }`;
        const sepStr = targetCall.arguments.length > 0 ? ", " : "";
        content = `${original.slice(0, closeParenIdx)}${sepStr}${appended}${original.slice(closeParenIdx)}`;
      }
      break;
    }
    case "convert_to_using": {
      const tsSource = source!;
      const varName = fix.variableName?.trim();
      if (!varName) throw new Error("convert_to_using requires non-empty variableName");
      let targetStmt: ts.VariableStatement | undefined;
      const findVarStmt = (n: ts.Node): void => {
        if (targetStmt) return;
        if (
          ts.isVariableStatement(n)
          && (n.declarationList.flags & ts.NodeFlags.Using) === 0
          && n.declarationList.declarations.length === 1
        ) {
          const d = n.declarationList.declarations[0]!;
          const dLine = tsSource.getLineAndCharacterOfPosition(d.getStart(tsSource)).line + 1;
          if (dLine === fix.line && ts.isIdentifier(d.name) && d.name.text === varName) {
            targetStmt = n;
            return;
          }
        }
        ts.forEachChild(n, findVarStmt);
      };
      findVarStmt(tsSource);
      if (!targetStmt) {
        throw new Error(`Variable declaration '${varName}' on line ${String(fix.line)} was not found`);
      }
      const listStart = targetStmt.declarationList.getStart(tsSource);
      const declStart = targetStmt.declarationList.declarations[0]!.getStart(tsSource);
      const replacementKw = fix.isAsync ? "await using " : "using ";
      content = `${original.slice(0, listStart)}${replacementKw}${original.slice(declStart)}`;
      break;
    }
    case "replace_syntax_pattern": {
      if (!fix.matchedText || typeof fix.replacement !== "string") {
        throw new Error("replace_syntax_pattern requires matchedText and replacement");
      }
      const lines = original.split("\n");
      if (fix.line < 1 || fix.line > lines.length) {
        throw new Error(`Line ${String(fix.line)} is out of bounds`);
      }
      let lineStartOffset = 0;
      for (let i = 0; i < fix.line - 1; i += 1) {
        lineStartOffset += lines[i]!.length + 1;
      }
      const searchFrom = fix.column && fix.column > 1 ? lineStartOffset + (fix.column - 1) : lineStartOffset;
      let matchIdx = original.indexOf(fix.matchedText, searchFrom);
      if (matchIdx === -1 && searchFrom > lineStartOffset) {
        matchIdx = original.indexOf(fix.matchedText, lineStartOffset);
      }
      if (matchIdx === -1) {
        throw new Error(`Syntax pattern match '${fix.matchedText}' was not found on line ${String(fix.line)}`);
      }
      content = `${original.slice(0, matchIdx)}${fix.replacement}${original.slice(matchIdx + fix.matchedText.length)}`;
      break;
    }
    case "replace_sync_io_call": {
      const tsSource = source!;
      if (!fix.callText || !fix.replacementText) {
        throw new Error("replace_sync_io_call requires non-empty callText and replacementText");
      }
      let targetCall: ts.CallExpression | undefined;
      const sameTextCalls: ts.CallExpression[] = [];
      const findSyncCall = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && n.getText(tsSource) === fix.callText) {
          sameTextCalls.push(n);
          if (!targetCall && tsSource.getLineAndCharacterOfPosition(n.getStart(tsSource)).line + 1 === fix.line) {
            targetCall = n;
          }
        }
        ts.forEachChild(n, findSyncCall);
      };
      findSyncCall(tsSource);
      if (!targetCall && sameTextCalls.length === 1) {
        targetCall = sameTextCalls[0];
      }
      if (!targetCall) {
        throw new Error(`Synchronous I/O call '${fix.callText}' on line ${String(fix.line)} was not found`);
      }
      const parentIsParensNeeded =
        ts.isPropertyAccessExpression(targetCall.parent)
        || ts.isElementAccessExpression(targetCall.parent)
        || ts.isCallExpression(targetCall.parent);
      const rep = parentIsParensNeeded && fix.replacementText.startsWith("await ")
        ? `(${fix.replacementText})`
        : fix.replacementText;
      let edited = `${original.slice(0, targetCall.getStart(tsSource))}${rep}${original.slice(targetCall.end)}`;
      if (fix.importPromisesSymbol) {
        const editedSource = await parse(file, edited);
        edited = await importSymbol(editedSource, "node:fs/promises", fix.importPromisesSymbol);
      }
      content = edited;
      break;
    }
    case "add_abort_signal_parameter": {
      const tsSource = source!;
      const clsName = fix.className?.trim();
      const methodName = fix.methodName?.trim();
      if (!clsName || !methodName) {
        throw new Error("add_abort_signal_parameter requires non-empty className and methodName");
      }
      const cls = findClass(tsSource, clsName);
      const method = unique(
        cls.members.filter((m): m is ts.MethodDeclaration => ts.isMethodDeclaration(m) && nameOf(m.name) === methodName),
        `method '${clsName}.${methodName}'`,
      );
      const usedParamNames = new Set(
        method.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : "")).filter(Boolean),
      );
      const paramIdent = !usedParamNames.has("options") ? "options" : "abortOptions";
      const paramDeclText = `${paramIdent}?: { readonly signal?: AbortSignal }`;
      if (method.parameters.length === 0) {
        const openParenIdx = original.indexOf("(", method.name.end);
        const closeParenIdx = original.indexOf(")", openParenIdx);
        if (openParenIdx === -1 || closeParenIdx === -1) {
          throw new Error(`Malformed parameter list on '${clsName}.${methodName}'`);
        }
        content = `${original.slice(0, closeParenIdx)}${paramDeclText}${original.slice(closeParenIdx)}`;
      } else {
        const lastParam = method.parameters[method.parameters.length - 1]!;
        const closeParenIdx = original.indexOf(")", lastParam.end);
        if (closeParenIdx === -1) {
          throw new Error(`Malformed parameter list on '${clsName}.${methodName}'`);
        }
        const between = original.slice(lastParam.end, closeParenIdx);
        const hasTrailingComma = between.includes(",");
        const sepStr = hasTrailingComma ? " " : ", ";
        content = `${original.slice(0, lastParam.end)}${sepStr}${paramDeclText}${original.slice(lastParam.end)}`;
      }
      break;
    }
    case "redact_log_pii_field": {
      const tsSource = source!;
      const propName = fix.propertyName?.trim();
      if (!propName) {
        throw new Error("redact_log_pii_field requires non-empty propertyName");
      }
      let targetProp: ts.PropertyAssignment | ts.ShorthandPropertyAssignment | undefined;
      const findLogProp = (n: ts.Node): void => {
        if (targetProp) return;
        if (
          (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n))
          && nameOf(n.name) === propName
          && tsSource.getLineAndCharacterOfPosition(n.getStart(tsSource)).line + 1 === fix.line
        ) {
          targetProp = n;
          return;
        }
        ts.forEachChild(n, findLogProp);
      };
      findLogProp(tsSource);
      if (!targetProp) {
        throw new Error(`Log property '${propName}' on line ${String(fix.line)} was not found`);
      }
      if (ts.isPropertyAssignment(targetProp)) {
        content = `${original.slice(0, targetProp.initializer.getStart(tsSource))}"[REDACTED]"${original.slice(targetProp.initializer.end)}`;
      } else {
        content = `${original.slice(0, targetProp.getStart(tsSource))}${propName}: "[REDACTED]"${original.slice(targetProp.end)}`;
      }
      break;
    }
    case "preserve_error_cause": {
      const tsSource = source!;
      const catchVarName = fix.catchVarName?.trim();
      if (!catchVarName || !fix.newExprText) {
        throw new Error("preserve_error_cause requires non-empty catchVarName and newExprText");
      }
      identifier(catchVarName);
      let targetNew: ts.NewExpression | undefined;
      const findNewExpr = (n: ts.Node): void => {
        if (targetNew) return;
        if (
          ts.isNewExpression(n)
          && tsSource.getLineAndCharacterOfPosition(n.getStart(tsSource)).line + 1 === fix.line
          && n.getText(tsSource) === fix.newExprText
        ) {
          targetNew = n;
          return;
        }
        ts.forEachChild(n, findNewExpr);
      };
      findNewExpr(tsSource);
      if (!targetNew || !targetNew.arguments) {
        throw new Error(`Thrown new expression '${fix.newExprText}' on line ${String(fix.line)} was not found`);
      }
      if (fix.mode === "inject-cause-prop") {
        const lastArg = targetNew.arguments[targetNew.arguments.length - 1];
        if (!lastArg || !ts.isObjectLiteralExpression(lastArg)) {
          throw new Error("Expected trailing options object literal for inject-cause-prop");
        }
        if (lastArg.properties.length === 0) {
          content = `${original.slice(0, lastArg.getStart(tsSource))}{ cause: ${catchVarName} }${original.slice(lastArg.end)}`;
        } else {
          const lastProp = lastArg.properties[lastArg.properties.length - 1]!;
          const between = original.slice(lastProp.end, lastArg.end - 1);
          const hasTrailingComma = between.includes(",");
          const prefix = hasTrailingComma ? "" : ",";
          content = `${original.slice(0, lastProp.end)}${prefix} cause: ${catchVarName}${original.slice(lastProp.end)}`;
        }
      } else {
        const closeParenIdx = targetNew.end - 1;
        if (original[closeParenIdx] !== ")") {
          throw new Error("Malformed new expression closing parenthesis");
        }
        const sepStr = targetNew.arguments.length > 0 ? ", " : "";
        content = `${original.slice(0, closeParenIdx)}${sepStr}{ cause: ${catchVarName} }${original.slice(closeParenIdx)}`;
      }
      break;
    }
    case "replace_insecure_random": {
      const tsSource = source!;
      if (!fix.matchedText || !fix.replacementText) {
        throw new Error("replace_insecure_random requires non-empty matchedText and replacementText");
      }
      let targetCall: ts.CallExpression | undefined;
      const findRandomExpr = (n: ts.Node): void => {
        if (targetCall) return;
        if (
          ts.isCallExpression(n)
          && tsSource.getLineAndCharacterOfPosition(n.getStart(tsSource)).line + 1 === fix.line
          && n.getText(tsSource) === fix.matchedText
        ) {
          targetCall = n;
          return;
        }
        ts.forEachChild(n, findRandomExpr);
      };
      findRandomExpr(tsSource);
      if (!targetCall) {
        throw new Error(`Insecure random expression '${fix.matchedText}' on line ${String(fix.line)} was not found`);
      }
      content = `${original.slice(0, targetCall.getStart(tsSource))}${fix.replacementText}${original.slice(targetCall.end)}`;
      break;
    }
    default:
      throw new Error(`Diagnostic fix '${(fix as { type: string }).type}' requires a manual semantic decision; no files changed`);
  }
  if (shouldParseTs) {
    await parse(file, content);
  }
  const result = { file, changed: content !== original, content, sourceHash };
  if (options.dryRun === false && result.changed) {
    const temporary = `${file}.supacloud-fix-${randomUUID()}`;
    try {
      await writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: stat.mode });
      if (await readFile(file, "utf8") !== original) throw new Error("Target changed while preparing the fix");
      await rename(temporary, file);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
  return result;
}

async function parse(file: string, text: string): Promise<ts.SourceFile> {
  const result = (await ts.transpileModule(text, {
    fileName: file,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ESNext, experimentalDecorators: true },
  }));
  if (result.diagnostics?.some((item) => item.category === ts.DiagnosticCategory.Error)) {
    throw new Error("Cannot fix syntactically invalid TypeScript");
  }
  return (await ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
}

function unique<T>(items: readonly T[], description: string): T {
  const [item] = items;
  if (items.length !== 1 || item === undefined) {
    throw new Error(`Expected exactly one ${description}; found ${items.length}`);
  }
  return item;
}

function identifier(value: string): void {
  if (!/^[A-Za-z_$][\w$]*$/.test(value)) throw new Error(`Invalid identifier '${value}'`);
}

function nameOf(name: ts.PropertyName | undefined): string {
  if (!name) return "";
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : "";
}

function property(object: ts.ObjectLiteralExpression, key: string): ts.PropertyAssignment | undefined {
  if (object.properties.some((item) => !ts.isPropertyAssignment(item) || ts.isComputedPropertyName(item.name))) {
    throw new Error("Fix requires explicit static object properties");
  }
  const values = object.properties.filter((item): item is ts.PropertyAssignment =>
    ts.isPropertyAssignment(item) && nameOf(item.name) === key);
  if (values.length > 1) throw new Error(`Duplicate '${key}' property`);
  return values[0];
}

function stringProperty(object: ts.ObjectLiteralExpression, key: string): string | undefined {
  const value = property(object, key)?.initializer;
  return value && ts.isStringLiteral(value) ? value.text : undefined;
}

function removeObjectProperty(
  original: string,
  tsSource: ts.SourceFile,
  prop: ts.PropertyAssignment,
): { readonly start: number; readonly end: number; readonly replacement: string } {
  let start = prop.getStart(tsSource);
  let end = prop.end;
  if (original[end] === ",") end += 1;
  while (end < original.length && (original[end] === " " || original[end] === "\t")) end += 1;
  if (original[end] === "\r") end += 1;
  if (original[end] === "\n") end += 1;
  const prevNewline = original.lastIndexOf("\n", start - 1);
  if (prevNewline !== -1 && /^[ \t]*$/.test(original.slice(prevNewline + 1, start))) {
    start = prevNewline + 1;
  }
  return { start, end, replacement: "" };
}

function removeOrUpdateObjectArrayProperty(
  original: string,
  tsSource: ts.SourceFile,
  prop: ts.PropertyAssignment,
  array: ts.ArrayLiteralExpression,
  kept: readonly string[],
): { readonly start: number; readonly end: number; readonly replacement: string } {
  if (kept.length === 0) {
    return removeObjectProperty(original, tsSource, prop);
  }
  return {
    start: array.getStart(tsSource),
    end: array.end,
    replacement: `[${kept.join(", ")}]`,
  };
}

function filterWeaveArrayElements(
  tsSource: ts.SourceFile,
  weaveArray: ts.ArrayLiteralExpression,
  fabricId: string,
  targetPolicyId: string,
): { readonly kept: string[]; readonly matchCount: number } {
  const strippedPolicyId = targetPolicyId.endsWith("@importers")
    ? targetPolicyId.slice(0, -"@importers".length)
    : undefined;
  const kept: string[] = [];
  let matchCount = 0;
  for (const [idx, elem] of weaveArray.elements.entries()) {
    if (!ts.isObjectLiteralExpression(elem)) {
      throw new Error("Fabric weave entries must be static object literals");
    }
    const entryId = stringProperty(elem, "id")?.trim() || `${fabricId}#${idx}`;
    if (entryId === targetPolicyId || (strippedPolicyId !== undefined && entryId === strippedPolicyId)) {
      matchCount += 1;
      continue;
    }
    kept.push(elem.getText(tsSource));
  }
  return { kept, matchCount };
}

function unwrapInlineFabricObject(expr: ts.Expression): ts.ObjectLiteralExpression | undefined {
  let cursor = expr;
  while (
    ts.isAsExpression(cursor)
    || ts.isSatisfiesExpression(cursor)
    || ts.isParenthesizedExpression(cursor)
  ) {
    cursor = cursor.expression;
  }
  if (ts.isObjectLiteralExpression(cursor)) return cursor;
  const calleeLeaf = ts.isCallExpression(cursor)
    ? cursor.expression.getText().split(".").pop()
    : undefined;
  if (
    ts.isCallExpression(cursor)
    && (calleeLeaf === "defineModuleFabric" || calleeLeaf === "defineTransitiveModuleFabric" || calleeLeaf === "defineControllerFabric")
    && cursor.arguments[0]
  ) {
    return unwrapInlineFabricObject(cursor.arguments[0]);
  }
  return undefined;
}

function resolveModuleFabricObject(
  source: ts.SourceFile,
  initializer: ts.Expression,
): { readonly object: ts.ObjectLiteralExpression; readonly inline: boolean } {
  const inlineObj = unwrapInlineFabricObject(initializer);
  if (inlineObj) {
    return { object: inlineObj, inline: true };
  }
  if (ts.isIdentifier(initializer)) {
    for (const stmt of source.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === initializer.text && decl.initializer) {
          const resolved = unwrapInlineFabricObject(decl.initializer);
          if (resolved) {
            return { object: resolved, inline: false };
          }
        }
      }
    }
  }
  throw new Error("Module fabric must be a static object literal, defineModuleFabric({...}), or defineTransitiveModuleFabric({...})");
}

async function replaceProperty(
  source: ts.SourceFile,
  object: ts.ObjectLiteralExpression,
  key: string,
  value: ts.Expression,
): Promise<string> {
  const previous = property(object, key);
  const text = await ts.printNode(value);
  if (previous) return source.text.slice(0, previous.initializer.getStart(source)) + text + source.text.slice(previous.initializer.end);
  const position = object.end - 1;
  const separator = object.properties.length && !object.properties.hasTrailingComma ? "," : "";
  return source.text.slice(0, position) + `${separator} ${key}: ${text}` + source.text.slice(position);
}

function findClass(source: ts.SourceFile, name: string): ts.ClassDeclaration {
  return unique(source.statements.filter((statement): statement is ts.ClassDeclaration =>
    ts.isClassDeclaration(statement) && statement.name?.text === name), `class '${name}'`);
}

function decoratorObject(node: ts.ClassDeclaration, name: string): ts.ObjectLiteralExpression {
  const decorator = unique((ts.getDecorators(node) ?? []).filter((item) =>
    ts.isCallExpression(item.expression) && item.expression.expression.getText() === name), `@${name} decorator`);
  const argument = ts.isCallExpression(decorator.expression) ? decorator.expression.arguments[0] : undefined;
  if (!argument || !ts.isObjectLiteralExpression(argument)) throw new Error(`@${name} requires a static object`);
  return argument;
}

interface NamedModuleEntry {
  readonly name: string | undefined;
  readonly symbolName: string | undefined;
  readonly object: ts.ObjectLiteralExpression;
}

function namedModuleEntries(source: ts.SourceFile): NamedModuleEntry[] {
  const result: NamedModuleEntry[] = [];
  for (const statement of source.statements) {
    if (ts.isClassDeclaration(statement) && (ts.getDecorators(statement) ?? []).some((item) =>
      ts.isCallExpression(item.expression) && item.expression.expression.getText() === "Module")) {
      const obj = decoratorObject(statement, "Module");
      result.push({
        name: stringProperty(obj, "name") ?? statement.name?.text,
        symbolName: statement.name?.text,
        object: obj,
      });
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const call = declaration.initializer;
        if (call && ts.isCallExpression(call) &&
          ["defineModule", "defineFeatureSlice"].includes(call.expression.getText()) &&
          call.arguments[0] && ts.isObjectLiteralExpression(call.arguments[0])) {
          const obj = call.arguments[0];
          const sym = ts.isIdentifier(declaration.name) ? declaration.name.text : undefined;
          result.push({
            name: stringProperty(obj, "name") ?? sym,
            symbolName: sym,
            object: obj,
          });
        }
      }
    }
  }
  return result;
}

function moduleObjects(source: ts.SourceFile): ts.ObjectLiteralExpression[] {
  return namedModuleEntries(source).map((entry) => entry.object);
}

async function importSymbol(source: ts.SourceFile, path: string, symbol: string): Promise<string> {
  identifier(symbol);
  const current = resolve(source.fileName).replace(/\.(tsx?|mts|cts)$/, "");
  const target = resolve(dirname(source.fileName), path).replace(/\.(tsx?|mts|cts)$/, "");
  if (current === target) return source.text;
  const matches = source.statements.filter((item) =>
    ts.isImportDeclaration(item) && ts.isStringLiteral(item.moduleSpecifier) && item.moduleSpecifier.text === path);
  if (matches.length > 1) throw new Error(`Ambiguous imports from '${path}'`);
  const match = matches[0];
  if (match && ts.isImportDeclaration(match) && match.importClause?.namedBindings &&
    ts.isNamedImports(match.importClause.namedBindings) && match.importClause.phaseModifier !== ts.SyntaxKind.TypeKeyword) {
    if (match.importClause.namedBindings.elements.some((item) => item.name.text === symbol)) return source.text;
    const bindings = match.importClause.namedBindings;
    const updated = ts.factory.updateNamedImports(bindings, [
      ...bindings.elements,
      ts.factory.createImportSpecifier(false, undefined, ts.factory.createIdentifier(symbol)),
    ]);
    return source.text.slice(0, bindings.getStart(source)) +
      (await ts.printNode(updated)) +
      source.text.slice(bindings.end);
  }
  if (match) throw new Error(`Import from '${path}' is not a named value import`);
  return `import { ${symbol} } from ${JSON.stringify(path)};\n${source.text}`;
}

function insertZModelBlockIndex(source: string, modelName: string, fields: readonly string[]): string {
  const escaped = modelName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headerRe = new RegExp(`\\bmodel\\s+${escaped}\\s*\\{`, "g");
  const matches = [...source.matchAll(headerRe)];
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one 'model ${modelName} {' declaration; found ${String(matches.length)}`);
  }
  const header = matches[0]!;
  const openBraceIdx = header.index! + header[0].lastIndexOf("{");
  let depth = 0;
  let closeBraceIdx = -1;
  for (let i = openBraceIdx; i < source.length; i += 1) {
    const ch = source[i]!;
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      const q = ch;
      i += 1;
      while (i < source.length && source[i] !== q) {
        if (source[i] === "\\") i += 1;
        i += 1;
      }
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        closeBraceIdx = i;
        break;
      }
    }
  }
  if (closeBraceIdx === -1) {
    throw new Error(`Unclosed 'model ${modelName}' block`);
  }
  const bodySlice = source.slice(openBraceIdx + 1, closeBraceIdx);
  const indentMatch = /^([ \t]+)\S/m.exec(bodySlice);
  const indent = indentMatch?.[1] ?? "  ";
  const lineStartBeforeClose = source.lastIndexOf("\n", closeBraceIdx - 1);
  const insertAt = lineStartBeforeClose > openBraceIdx ? lineStartBeforeClose + 1 : closeBraceIdx;
  const prefix = insertAt === closeBraceIdx && !source.slice(openBraceIdx + 1, closeBraceIdx).endsWith("\n") ? "\n" : "";
  return `${source.slice(0, insertAt)}${prefix}${indent}@@index([${fields.join(", ")}])\n${source.slice(insertAt)}`;
}

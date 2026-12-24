import {
  analyzeRebacSpecInvariants,
  parseZModelRebacSpec,
  type RebacModuleSpec,
} from "@supacloud/db";
import { featureTransitionForRoute } from "./feature";
import { routeSchemaGraphKey } from "./route-schema-aot";
import type {
  ApplicationGraph,
  AspectRefNode,
  CommandNode,
  ControllerNode,
  Diagnostic,
  JobNode,
  ModuleNode,
  RebacOperationContractNode,
  RouteNode,
} from "./types";
import { joinRoutePaths } from "./util";

export const REBAC_ASPECT_NAMES = new Set<string>([
  "rebacGuardAspect",
  "createRebacGuardAspect",
]);

export interface OperationRebacInspection {
  readonly domainType?: string;
  readonly permission: string;
  readonly resourceParam: string;
  readonly staticDomainId?: string;
  readonly enforcement: "command-authorizer" | "authz-aspect" | "decorator-metadata";
  readonly rlsProtected?: boolean;
  readonly parentDomainType?: string;
}

interface EffectiveRebacContract {
  readonly domainType?: string;
  readonly permission?: string;
  readonly resourceParam: string;
  readonly staticDomainId?: string;
  readonly forbiddenCode?: string;
  readonly source: "aspect" | "decorator";
  readonly file: string;
  readonly line?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readTrimmedString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function extractRebacAspectContract(
  aspects: readonly AspectRefNode[] | undefined,
  fallbackFile: string,
): {
  readonly present: boolean;
  readonly domainType?: string;
  readonly permission?: string;
  readonly resourceParam?: string;
  readonly staticDomainId?: string;
  readonly forbiddenCode?: string;
  readonly file: string;
} | undefined {
  if (!aspects || aspects.length === 0) return undefined;
  const matched = aspects.find((asp) => REBAC_ASPECT_NAMES.has(asp.name));
  if (!matched) return undefined;
  const firstArg = matched.factoryArgs?.[0];
  const cfg = isPlainRecord(firstArg) ? firstArg : undefined;
  const domainType = cfg ? readTrimmedString(cfg, "domainType") : undefined;
  const permission = cfg ? readTrimmedString(cfg, "permission") : undefined;
  const resourceParam = cfg ? readTrimmedString(cfg, "resourceParam") : undefined;
  const staticDomainId = cfg ? readTrimmedString(cfg, "staticDomainId") : undefined;
  const forbiddenCode = cfg ? readTrimmedString(cfg, "forbiddenCode") : undefined;
  return {
    present: true,
    ...(domainType !== undefined ? { domainType } : {}),
    ...(permission !== undefined ? { permission } : {}),
    ...(resourceParam !== undefined ? { resourceParam } : {}),
    ...(staticDomainId !== undefined ? { staticDomainId } : {}),
    ...(forbiddenCode !== undefined ? { forbiddenCode } : {}),
    file: matched.file ?? fallbackFile,
  };
}

function buildEffectiveRebacContract(input: {
  readonly aspects?: readonly AspectRefNode[];
  readonly moduleAspects?: readonly AspectRefNode[];
  readonly rebac?: RebacOperationContractNode;
  readonly controllerRebac?: RebacOperationContractNode;
  readonly operationPermission?: string;
  readonly file: string;
  readonly line?: number;
}): EffectiveRebacContract | undefined {
  const aspectCfg =
    extractRebacAspectContract(input.aspects, input.file)
    ?? extractRebacAspectContract(input.moduleAspects, input.file);
  const dec = input.rebac;
  const ctrlDec = input.controllerRebac;

  if (!aspectCfg && !dec) {
    return undefined;
  }

  const domainType =
    aspectCfg?.domainType
    ?? dec?.domainType
    ?? ctrlDec?.domainType;
  const permission =
    aspectCfg?.permission
    ?? dec?.permission
    ?? input.operationPermission?.trim()
    ?? undefined;
  const resourceParam =
    aspectCfg?.resourceParam
    ?? dec?.resourceParam
    ?? ctrlDec?.resourceParam
    ?? "id";
  const staticDomainId = aspectCfg?.staticDomainId ?? dec?.staticDomainId;
  const forbiddenCode = aspectCfg?.forbiddenCode ?? dec?.forbiddenCode ?? ctrlDec?.forbiddenCode;
  const source: "aspect" | "decorator" = aspectCfg ? "aspect" : "decorator";
  const file = dec?.file ?? input.file;
  const line = dec?.line ?? input.line;

  return {
    ...(domainType !== undefined ? { domainType } : {}),
    ...(permission !== undefined ? { permission } : {}),
    resourceParam,
    ...(staticDomainId !== undefined ? { staticDomainId } : {}),
    ...(forbiddenCode !== undefined ? { forbiddenCode } : {}),
    source,
    file,
    ...(line !== undefined ? { line } : {}),
  };
}

function resolveSchemaRecord(
  graph: ApplicationGraph,
  schemaImports: Readonly<Record<string, string>> | undefined,
  ownerImportPath: string | undefined,
  symbol: string | undefined,
): Record<string, unknown> | undefined {
  if (!symbol || !graph.routeSchemas) return undefined;
  const mappedImport = schemaImports?.[symbol] ?? ownerImportPath;
  const direct = graph.routeSchemas[routeSchemaGraphKey(mappedImport, symbol)];
  if (direct) return direct;
  const fallback = graph.routeSchemas[routeSchemaGraphKey(ownerImportPath, symbol)];
  if (fallback) return fallback;
  const suffix = `:${symbol}`;
  for (const [key, schema] of Object.entries(graph.routeSchemas)) {
    if (key.endsWith(suffix)) return schema;
  }
  return undefined;
}

function schemaAcceptsString(propSchema: unknown): boolean {
  if (!isPlainRecord(propSchema)) return true;
  const typeVal = propSchema["type"];
  if (typeVal === "string") return true;
  if (Array.isArray(typeVal)) {
    return typeVal.includes("string");
  }
  if (typeVal === "number" || typeVal === "integer" || typeVal === "boolean" || typeVal === "object" || typeVal === "array" || typeVal === "null") {
    return false;
  }
  for (const comb of ["anyOf", "oneOf"] as const) {
    const branches = propSchema[comb];
    if (Array.isArray(branches) && branches.length > 0) {
      return branches.some((b) => schemaAcceptsString(b));
    }
  }
  // No explicit primitive restriction (e.g. untyped or $ref) -> do not false-positive
  return true;
}

function schemaPropertyTypeLabel(propSchema: unknown): string {
  if (!isPlainRecord(propSchema)) return "unknown";
  const t = propSchema["type"];
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return t.map(String).join(" | ");
  return "non-string";
}

function checkResourceParamCompatibility(input: {
  readonly resourceParam: string;
  readonly ownerLabel: string;
  readonly file: string;
  readonly line?: number;
  readonly hasConcreteInputSource: boolean;
  readonly knownFieldNames: ReadonlySet<string>;
  readonly fieldSchemas: ReadonlyMap<string, unknown>;
  readonly routePathParams?: readonly string[];
  readonly diagnostics: Diagnostic[];
}): void {
  const { resourceParam, ownerLabel, file, line, hasConcreteInputSource, knownFieldNames, fieldSchemas, routePathParams, diagnostics } = input;
  if (!hasConcreteInputSource) return;

  if (!knownFieldNames.has(resourceParam)) {
    const singleParamSuggestion =
      routePathParams && routePathParams.length === 1
        ? `Set resourceParam: ${JSON.stringify(routePathParams[0])} to match route path parameter ":${routePathParams[0]}".`
        : `Add "${resourceParam}" to ${ownerLabel} inputs, set resourceParam to one of [${[...knownFieldNames].sort().join(", ")}], or declare staticDomainId: "*".`;
    diagnostics.push({
      severity: "error",
      code: "rebac-unknown-resource-param",
      errorCode: "SC4041",
      docsUrl: "https://supacloud.dev/errors/SC4041",
      file,
      ...(line !== undefined ? { line } : {}),
      message: `${ownerLabel} configures ReBAC resourceParam "${resourceParam}", which is not present in declared inputs [${[...knownFieldNames].sort().join(", ")}].`,
      suggestion: singleParamSuggestion,
    });
    return;
  }

  const propSchema = fieldSchemas.get(resourceParam);
  if (propSchema !== undefined && !schemaAcceptsString(propSchema)) {
    diagnostics.push({
      severity: "error",
      code: "rebac-unknown-resource-param",
      errorCode: "SC4041",
      docsUrl: "https://supacloud.dev/errors/SC4041",
      file,
      ...(line !== undefined ? { line } : {}),
      message: `${ownerLabel} configures ReBAC resourceParam "${resourceParam}", but its declared schema type is "${schemaPropertyTypeLabel(propSchema)}" instead of string.`,
      suggestion: `Change "${resourceParam}" to a string/UUID schema or point resourceParam at the string resource ID field.`,
    });
  }
}

function collectObjectSchemaFields(
  schema: Record<string, unknown> | undefined,
  knownFieldNames: Set<string>,
  fieldSchemas: Map<string, unknown>,
): boolean {
  if (!schema) return false;
  const props = schema["properties"];
  if (!isPlainRecord(props)) return false;
  for (const [k, v] of Object.entries(props)) {
    knownFieldNames.add(k);
    if (!fieldSchemas.has(k)) {
      fieldSchemas.set(k, v);
    }
  }
  return true;
}

/**
 * Compile-time ReBAC operation contract & parameter-binding validation
 * (`SC4040` rebac-missing-contract, `SC4041` rebac-unknown-resource-param).
 * Runs offline inside `validateGraph`, `compileProject`, `checkProject`, and LSP.
 */
export function validateRebacOperationContracts(graph: ApplicationGraph): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];

  for (const mod of graph.modules) {
    const modAspects = mod.aspects ?? [];

    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const fullPath = joinRoutePaths(ctrl.path, route.path);
        const opLabel = `route ${route.method} ${fullPath}`;
        const featureTransition = featureTransitionForRoute(mod, ctrl, route);
        const boundCmdRef = route.command ?? featureTransition?.command;
        const boundCmd = boundCmdRef === undefined
          ? undefined
          : mod.commands.find((c) => c.className === boundCmdRef || c.name === boundCmdRef);
        const effectivePerm = route.permission ?? boundCmd?.permission ?? featureTransition?.permission;

        const contract = buildEffectiveRebacContract({
          ...(route.aspects !== undefined ? { aspects: route.aspects } : {}),
          moduleAspects: modAspects,
          ...(route.rebac !== undefined ? { rebac: route.rebac } : {}),
          ...(ctrl.rebac !== undefined ? { controllerRebac: ctrl.rebac } : {}),
          ...(effectivePerm !== undefined ? { operationPermission: effectivePerm } : {}),
          file: ctrl.file,
        });
        if (!contract) continue;

        if (!contract.domainType) {
          diagnostics.push({
            severity: "error",
            code: "rebac-missing-contract",
            errorCode: "SC4040",
            docsUrl: "https://supacloud.dev/errors/SC4040",
            file: contract.file,
            ...(contract.line !== undefined ? { line: contract.line } : {}),
            message: `${opLabel} uses ReBAC authorization without a resolved domainType.`,
            suggestion: `Pass { domainType: "<domain>" } in rebacGuardAspect(...) (or cascade it from a Fabric / @Controller via optionsStrategy: "merge").`,
          });
        }
        if (!contract.permission) {
          diagnostics.push({
            severity: "error",
            code: "rebac-missing-contract",
            errorCode: "SC4040",
            docsUrl: "https://supacloud.dev/errors/SC4040",
            file: contract.file,
            ...(contract.line !== undefined ? { line: contract.line } : {}),
            message: `${opLabel} uses ReBAC authorization without a resolved permission token.`,
            suggestion: `Declare permission: "<domain>:<action>" on the route/command or inside rebacGuardAspect({ permission: "<domain>:<action>" }).`,
          });
        }

        if (!contract.staticDomainId) {
          const knownFields = new Set<string>();
          const fieldSchemas = new Map<string, unknown>();
          let hasConcreteInput = false;

          for (const p of route.pathParams ?? []) {
            knownFields.add(p);
            hasConcreteInput = true;
          }
          for (const p of route.paramBindings ?? []) {
            knownFields.add(p);
            hasConcreteInput = true;
          }
          for (const q of route.queryBindings ?? []) {
            knownFields.add(q);
            hasConcreteInput = true;
          }
          if (route.schemaKinds?.params !== "opaque") {
            const s = resolveSchemaRecord(graph, ctrl.schemaImports, ctrl.importPath, route.params);
            if (collectObjectSchemaFields(s, knownFields, fieldSchemas)) hasConcreteInput = true;
          }
          if (route.schemaKinds?.body !== "opaque") {
            const s = resolveSchemaRecord(graph, ctrl.schemaImports, ctrl.importPath, route.body);
            if (collectObjectSchemaFields(s, knownFields, fieldSchemas)) hasConcreteInput = true;
          }
          if (route.schemaKinds?.query !== "opaque") {
            const s = resolveSchemaRecord(graph, ctrl.schemaImports, ctrl.importPath, route.query);
            if (collectObjectSchemaFields(s, knownFields, fieldSchemas)) hasConcreteInput = true;
          }

          checkResourceParamCompatibility({
            resourceParam: contract.resourceParam,
            ownerLabel: opLabel,
            file: contract.file,
            ...(contract.line !== undefined ? { line: contract.line } : {}),
            hasConcreteInputSource: hasConcreteInput,
            knownFieldNames: knownFields,
            fieldSchemas,
            ...(route.pathParams !== undefined ? { routePathParams: route.pathParams } : {}),
            diagnostics,
          });
        }
      }
    }

    for (const cmd of mod.commands) {
      const cmdFile = cmd.file ?? mod.file;
      const contract = buildEffectiveRebacContract({
        ...(cmd.aspects !== undefined ? { aspects: cmd.aspects } : {}),
        moduleAspects: modAspects,
        ...(cmd.rebac !== undefined ? { rebac: cmd.rebac } : {}),
        ...(cmd.permission !== undefined ? { operationPermission: cmd.permission } : {}),
        file: cmdFile,
      });
      if (!contract) continue;

      if (!contract.domainType) {
        diagnostics.push({
          severity: "error",
          code: "rebac-missing-contract",
          errorCode: "SC4040",
          docsUrl: "https://supacloud.dev/errors/SC4040",
          file: contract.file,
          ...(contract.line !== undefined ? { line: contract.line } : {}),
          message: `command "${cmd.name}" uses ReBAC authorization without a resolved domainType.`,
          suggestion: `Declare domainType: "<domain>" in @RequirePermission(...) or rebacGuardAspect(...).`,
        });
      }
      if (!contract.permission) {
        diagnostics.push({
          severity: "error",
          code: "rebac-missing-contract",
          errorCode: "SC4040",
          docsUrl: "https://supacloud.dev/errors/SC4040",
          file: contract.file,
          ...(contract.line !== undefined ? { line: contract.line } : {}),
          message: `command "${cmd.name}" uses ReBAC authorization without a resolved permission token.`,
          suggestion: `Declare permission: "<domain>:<action>" on @Command("${cmd.name}").`,
        });
      }
    }

    for (const job of mod.jobs ?? []) {
      const jobFile = job.file ?? mod.file;
      const contract = buildEffectiveRebacContract({
        ...(job.aspects !== undefined ? { aspects: job.aspects } : {}),
        moduleAspects: modAspects,
        ...(job.rebac !== undefined ? { rebac: job.rebac } : {}),
        file: jobFile,
        ...(job.line !== undefined ? { line: job.line } : {}),
      });
      if (!contract) continue;

      if (!contract.domainType) {
        diagnostics.push({
          severity: "error",
          code: "rebac-missing-contract",
          errorCode: "SC4040",
          docsUrl: "https://supacloud.dev/errors/SC4040",
          file: contract.file,
          ...(contract.line !== undefined ? { line: contract.line } : {}),
          message: `job "${job.name}" uses ReBAC authorization without a resolved domainType.`,
          suggestion: `Pass { domainType: "<domain>" } in rebacGuardAspect(...) or @RequirePermission(...).`,
        });
      }
      if (!contract.permission) {
        diagnostics.push({
          severity: "error",
          code: "rebac-missing-contract",
          errorCode: "SC4040",
          docsUrl: "https://supacloud.dev/errors/SC4040",
          file: contract.file,
          ...(contract.line !== undefined ? { line: contract.line } : {}),
          message: `job "${job.name}" uses ReBAC authorization without a resolved permission token.`,
          suggestion: `Pass { permission: "<domain>:<action>" } in rebacGuardAspect(...) or @RequirePermission(...).`,
        });
      }

      if (!contract.staticDomainId && job.input && job.schemaKinds?.input !== "opaque") {
        const knownFields = new Set<string>();
        const fieldSchemas = new Map<string, unknown>();
        const schema = resolveSchemaRecord(graph, job.schemaImports, undefined, job.input);
        const hasConcrete = collectObjectSchemaFields(schema, knownFields, fieldSchemas);
        checkResourceParamCompatibility({
          resourceParam: contract.resourceParam,
          ownerLabel: `job "${job.name}"`,
          file: contract.file,
          ...(contract.line !== undefined ? { line: contract.line } : {}),
          hasConcreteInputSource: hasConcrete,
          knownFieldNames: knownFields,
          fieldSchemas,
          diagnostics,
        });
      }
    }
  }

  return diagnostics;
}

/** Parses ZModel ReBAC declarations safely when `supacloud:rebac` metadata is present. */
export function tryParseZModelRebacSpec(zmodelText: string | undefined): RebacModuleSpec | undefined {
  if (!zmodelText || !zmodelText.includes("supacloud:rebac")) return undefined;
  try {
    return parseZModelRebacSpec(zmodelText) ?? undefined;
  } catch {
    return undefined;
  }
}

function collectKnownRebacCatalog(spec: RebacModuleSpec): {
  readonly domains: ReadonlySet<string>;
  readonly permissions: ReadonlySet<string>;
} {
  const domains = new Set<string>();
  const permissions = new Set<string>();
  for (const d of spec.domains) {
    domains.add(d.domainType);
    for (const perms of Object.values(d.relationPermissions ?? {})) {
      for (const p of perms) permissions.add(p);
    }
    for (const pol of d.rlsPolicies ?? []) {
      if ("usingPermission" in pol && pol.usingPermission) permissions.add(pol.usingPermission);
      if ("checkPermission" in pol && pol.checkPermission) permissions.add(pol.checkPermission);
    }
  }
  for (const perms of Object.values(spec.roles.rolePermissions ?? {})) {
    for (const p of perms) permissions.add(p);
  }
  for (const byDomain of Object.values(spec.roles.dutyScopePermissions ?? {})) {
    for (const perms of Object.values(byDomain ?? {})) {
      for (const p of perms) permissions.add(p);
    }
  }
  return { domains, permissions };
}

/**
 * Cross-checks compiled ReBAC contracts and `<domain>:<action>` permissions
 * against declarative ZModel `supacloud:rebac*` metadata (`SC4042`), and lifts
 * `analyzeRebacSpecInvariants(spec)` findings into compiler diagnostics (`SC4043`).
 */
export function validateRebacZModelCatalog(input: {
  readonly graph?: ApplicationGraph;
  readonly zmodelText: string | undefined;
  readonly zmodelFile?: string;
}): Diagnostic[] {
  const spec = tryParseZModelRebacSpec(input.zmodelText);
  if (!spec) return [];

  const zmodelFile = input.zmodelFile ?? "schema.zmodel";
  const diagnostics: Diagnostic[] = [];

  for (const finding of analyzeRebacSpecInvariants(spec)) {
    diagnostics.push({
      severity: finding.severity === "error" ? "error" : "warn",
      code: "rebac-spec-invariant",
      errorCode: "SC4043",
      docsUrl: "https://supacloud.dev/errors/SC4043",
      file: zmodelFile,
      message: `[${finding.code}] ${finding.message}`,
      suggestion: "Align ZModel supacloud:rebac relations, supacloud:rebacRoles, supacloud:rebacDutyScope, and RLS policies so every declared permission is reachable.",
    });
  }

  if (!input.graph) return diagnostics;

  const catalog = collectKnownRebacCatalog(spec);
  const checkExplicitContract = (
    ownerLabel: string,
    contract: EffectiveRebacContract,
  ): void => {
    if (contract.domainType && !catalog.domains.has(contract.domainType)) {
      diagnostics.push({
        severity: "error",
        code: "rebac-catalog-mismatch",
        errorCode: "SC4042",
        docsUrl: "https://supacloud.dev/errors/SC4042",
        file: contract.file,
        ...(contract.line !== undefined ? { line: contract.line } : {}),
        message: `${ownerLabel} references unknown ReBAC domainType "${contract.domainType}"; declared domains in ${zmodelFile}: [${[...catalog.domains].sort().join(", ")}].`,
        suggestion: `Update domainType to one of [${[...catalog.domains].sort().join(", ")}] or declare @@meta("supacloud:rebac", "domain=${contract.domainType};...") in ${zmodelFile}.`,
      });
    }
    if (contract.permission && !catalog.permissions.has(contract.permission)) {
      diagnostics.push({
        severity: "error",
        code: "rebac-catalog-mismatch",
        errorCode: "SC4042",
        docsUrl: "https://supacloud.dev/errors/SC4042",
        file: contract.file,
        ...(contract.line !== undefined ? { line: contract.line } : {}),
        message: `${ownerLabel} requires unknown ReBAC permission "${contract.permission}"; declared permissions in ${zmodelFile}: [${[...catalog.permissions].sort().join(", ")}].`,
        suggestion: `Use a declared permission from ${zmodelFile} or add "${contract.permission}" to supacloud:rebac / supacloud:rebacRoles.`,
      });
    }
  };

  const checkScopedPermissionTypo = (
    ownerLabel: string,
    perm: string | undefined,
    file: string,
    line?: number,
  ): void => {
    if (!perm || !perm.includes(":")) return;
    const prefix = perm.slice(0, perm.indexOf(":"));
    if (!catalog.domains.has(prefix)) return;
    if (catalog.permissions.has(perm)) return;
    diagnostics.push({
      severity: "error",
      code: "rebac-catalog-mismatch",
      errorCode: "SC4042",
      docsUrl: "https://supacloud.dev/errors/SC4042",
      file,
      ...(line !== undefined ? { line } : {}),
      message: `${ownerLabel} declares permission "${perm}" under ReBAC domain "${prefix}", which is not declared in ${zmodelFile}.`,
      suggestion: `Fix the permission name typo or add "${perm}" to ${zmodelFile} supacloud:rebac / supacloud:rebacRoles.`,
    });
  };

  for (const mod of input.graph.modules) {
    const modAspects = mod.aspects ?? [];
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const fullPath = joinRoutePaths(ctrl.path, route.path);
        const opLabel = `route ${route.method} ${fullPath}`;
        const featureTransition = featureTransitionForRoute(mod, ctrl, route);
        const boundCmdRef = route.command ?? featureTransition?.command;
        const boundCmd = boundCmdRef === undefined
          ? undefined
          : mod.commands.find((c) => c.className === boundCmdRef || c.name === boundCmdRef);
        const effectivePerm = route.permission ?? boundCmd?.permission ?? featureTransition?.permission;
        const contract = buildEffectiveRebacContract({
          ...(route.aspects !== undefined ? { aspects: route.aspects } : {}),
          moduleAspects: modAspects,
          ...(route.rebac !== undefined ? { rebac: route.rebac } : {}),
          ...(ctrl.rebac !== undefined ? { controllerRebac: ctrl.rebac } : {}),
          ...(effectivePerm !== undefined ? { operationPermission: effectivePerm } : {}),
          file: ctrl.file,
        });
        if (contract) {
          checkExplicitContract(opLabel, contract);
        } else {
          checkScopedPermissionTypo(opLabel, route.permission, ctrl.file);
        }
      }
    }

    for (const cmd of mod.commands) {
      const cmdFile = cmd.file ?? mod.file;
      const contract = buildEffectiveRebacContract({
        ...(cmd.aspects !== undefined ? { aspects: cmd.aspects } : {}),
        moduleAspects: modAspects,
        ...(cmd.rebac !== undefined ? { rebac: cmd.rebac } : {}),
        ...(cmd.permission !== undefined ? { operationPermission: cmd.permission } : {}),
        file: cmdFile,
      });
      if (contract) {
        checkExplicitContract(`command "${cmd.name}"`, contract);
      } else {
        checkScopedPermissionTypo(`command "${cmd.name}"`, cmd.permission, cmdFile);
      }
    }

    for (const job of mod.jobs ?? []) {
      const jobFile = job.file ?? mod.file;
      const contract = buildEffectiveRebacContract({
        ...(job.aspects !== undefined ? { aspects: job.aspects } : {}),
        moduleAspects: modAspects,
        ...(job.rebac !== undefined ? { rebac: job.rebac } : {}),
        file: jobFile,
        ...(job.line !== undefined ? { line: job.line } : {}),
      });
      if (contract) {
        checkExplicitContract(`job "${job.name}"`, contract);
      }
    }
  }

  return diagnostics;
}

/**
 * Resolves the effective ReBAC inspection metadata for a route, command, or job
 * (shared across `inspectApplicationAspects`, `renderAspectDiffPreview`, and LSP hover).
 */
export function resolveOperationRebacInspection(input: {
  readonly kind: "route" | "command" | "job";
  readonly module: ModuleNode;
  readonly controller?: ControllerNode;
  readonly route?: RouteNode;
  readonly command?: CommandNode;
  readonly job?: JobNode;
  readonly rebacSpec?: RebacModuleSpec;
}): OperationRebacInspection | undefined {
  const modAspects = input.module.aspects ?? [];
  let contract: EffectiveRebacContract | undefined;
  let enforcement: OperationRebacInspection["enforcement"] = "decorator-metadata";

  if (input.kind === "route" && input.route && input.controller) {
    const featureTransition = featureTransitionForRoute(input.module, input.controller, input.route);
    const boundCmdRef = input.route.command ?? featureTransition?.command;
    const boundCmd = boundCmdRef === undefined
      ? undefined
      : input.module.commands.find((c) => c.className === boundCmdRef || c.name === boundCmdRef);
    const effectivePerm = input.route.permission ?? boundCmd?.permission ?? featureTransition?.permission;
    contract = buildEffectiveRebacContract({
      ...(input.route.aspects !== undefined ? { aspects: input.route.aspects } : {}),
      moduleAspects: modAspects,
      ...(input.route.rebac !== undefined ? { rebac: input.route.rebac } : {}),
      ...(input.controller.rebac !== undefined ? { controllerRebac: input.controller.rebac } : {}),
      ...(effectivePerm !== undefined ? { operationPermission: effectivePerm } : {}),
      file: input.controller.file,
    });
    if (!contract && boundCmd?.permission) {
      enforcement = "command-authorizer";
      const domainFromPerm = boundCmd.permission.includes(":")
        ? boundCmd.permission.slice(0, boundCmd.permission.indexOf(":"))
        : undefined;
      contract = {
        ...(domainFromPerm !== undefined ? { domainType: domainFromPerm } : {}),
        permission: boundCmd.permission,
        resourceParam: boundCmd.rebac?.resourceParam ?? "id",
        source: "decorator",
        file: boundCmd.file ?? input.controller.file,
      };
    } else if (contract) {
      enforcement = contract.source === "aspect" ? "authz-aspect" : (boundCmd ? "command-authorizer" : "decorator-metadata");
    }
  } else if (input.kind === "command" && input.command) {
    contract = buildEffectiveRebacContract({
      ...(input.command.aspects !== undefined ? { aspects: input.command.aspects } : {}),
      moduleAspects: modAspects,
      ...(input.command.rebac !== undefined ? { rebac: input.command.rebac } : {}),
      ...(input.command.permission !== undefined ? { operationPermission: input.command.permission } : {}),
      file: input.command.file ?? input.module.file,
    });
    if (!contract && input.command.permission) {
      const domainFromPerm = input.command.permission.includes(":")
        ? input.command.permission.slice(0, input.command.permission.indexOf(":"))
        : undefined;
      contract = {
        ...(domainFromPerm !== undefined ? { domainType: domainFromPerm } : {}),
        permission: input.command.permission,
        resourceParam: "id",
        source: "decorator",
        file: input.command.file ?? input.module.file,
      };
    }
    if (contract) {
      enforcement = contract.source === "aspect" ? "authz-aspect" : "command-authorizer";
    }
  } else if (input.kind === "job" && input.job) {
    contract = buildEffectiveRebacContract({
      ...(input.job.aspects !== undefined ? { aspects: input.job.aspects } : {}),
      moduleAspects: modAspects,
      ...(input.job.rebac !== undefined ? { rebac: input.job.rebac } : {}),
      file: input.job.file ?? input.module.file,
      ...(input.job.line !== undefined ? { line: input.job.line } : {}),
    });
    if (contract) {
      enforcement = contract.source === "aspect" ? "authz-aspect" : "decorator-metadata";
    }
  }

  if (!contract || !contract.permission) return undefined;

  const domainSpec = contract.domainType && input.rebacSpec
    ? input.rebacSpec.domains.find((d) => d.domainType === contract!.domainType)
    : undefined;

  return {
    ...(contract.domainType !== undefined ? { domainType: contract.domainType } : {}),
    permission: contract.permission,
    resourceParam: contract.resourceParam,
    ...(contract.staticDomainId !== undefined ? { staticDomainId: contract.staticDomainId } : {}),
    enforcement,
    ...(domainSpec !== undefined ? { rlsProtected: (domainSpec.rlsPolicies?.length ?? 0) > 0 } : {}),
    ...(domainSpec?.parentDomain !== undefined ? { parentDomainType: domainSpec.parentDomain.domainType } : {}),
  };
}

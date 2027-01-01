import { createHash } from "node:crypto";
import type {
  ApplicationGraph,
  AspectRefNode,
  ControllerNode,
  ModuleNode,
  ProviderNode,
  RouteNode,
  Scope,
  StaticAspectJsonValue,
} from "./types";
import { camelName, joinRoutePaths } from "./util";
import { compileRouteMonomorphicCacheKeyExtractor } from "./cache-and-invariant-aot";
import { canonical } from "./delivery-files";
import { featureTransitionForRoute } from "./feature";
import { collectModuleWovenAspects, dependencyFlags, resolveDependency } from "./di-resolution";
import {
  classifyNativeRoutePipelineReasons,
  type CollectedCompiledRouteValidators,
} from "./route-schema-aot";
import {
  ImportManager,
  normalizedResponseEntries,
  pascalName,
  type GenerateOptions,
} from "./codegen-shared";

export type FactoryKind = "services" | "request" | "job";

export function factoryOfScope(scope: Scope): FactoryKind {
  return scope === "application" ? "services" : scope;
}
export function usesDirectInvoker(controller: ControllerNode, route: RouteNode): boolean {
  return factoryOfScope(controller.scope) === "services"
    && route.command === undefined
    && route.effect === undefined
    && route.sse === undefined
    && route.ndjson === undefined
    && (route.aspects?.length ?? 0) === 0
    && Object.keys(route.responses ?? {}).length === 0
    && route.parse !== "none"
    && !(route.handlerParams ?? []).some((parameter) => parameter.kind === "context" || parameter.kind === "cookie")
    && (route.guards?.length ?? 0) === 0
    && (route.canMatch?.length ?? 0) === 0
    && (route.canDeactivate?.length ?? 0) === 0
    && (route.resolvers === undefined || Object.keys(route.resolvers).length === 0)
    && (route.paramTransforms === undefined || Object.keys(route.paramTransforms).length === 0)
    && (route.queryTransforms === undefined || Object.keys(route.queryTransforms).length === 0)
    && (route.paramDefaults === undefined || Object.keys(route.paramDefaults).length === 0)
    && (route.queryDefaults === undefined || Object.keys(route.queryDefaults).length === 0);
}

/** The same ordered instance plan drives emitted factories and inspection metadata. */
export function lifecyclePlan(module: ModuleNode, scope: Scope, kind: "init" | "destroy"): Array<{ key: string; index?: number }> {
  const plan: Array<{ key: string; index?: number }> = [];
  const multiIndices = new Map<string, number>();
  for (const provider of orderProviders(module.providers.filter((item) => item.scope === scope))) {
    const index = provider.multi ? (multiIndices.get(provider.token) ?? 0) : undefined;
    if (index !== undefined) multiIndices.set(provider.token, index + 1);
    if (provider.kind !== "existing" && (kind === "init" ? provider.hasOnInit : provider.hasOnDestroy)) {
      plan.push({ key: camelName(provider.token), ...(index === undefined ? {} : { index }) });
    }
  }
  for (const controller of module.controllers) {
    if (controller.scope === scope && (kind === "init" ? controller.hasOnInit : controller.hasOnDestroy)) {
      plan.push({ key: camelName(controller.className) });
    }
  }
  return plan;
}



export function indent(text: string, spaces: number): string {
  const pad = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? pad + line : line))
    .join("\n");
}


function renderStaticAspectJsonLiteral(value: StaticAspectJsonValue): string {
  if (
    value === null
    || typeof value === "string"
    || typeof value === "number"
    || typeof value === "boolean"
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => renderStaticAspectJsonLiteral(item)).join(", ")}]`;
  }
  const obj = value as Readonly<Record<string, StaticAspectJsonValue>>;
  const entries = Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}: ${renderStaticAspectJsonLiteral(obj[key]!)}`);
  return entries.length === 0 ? "{}" : `{ ${entries.join(", ")} }`;
}

/** Factory functions and CompiledModule descriptor generation for a single module. */
export class ModuleGenerator {
  private readonly pascal: string;
  private multiInstance = 0;
  private readonly injectableAspects: AspectRefNode[];
  private readonly configuredAspectVarByKey = new Map<string, string>();
  private readonly targetMetaVarByKey = new Map<string, string>();
  private readonly targetConstantLines: string[] = [];
  private moduleTargetsMapVarName?: string;
  /** Token -> local variable name within each factory. */
  private readonly locals: Record<FactoryKind, Map<string, string>> = {
    services: new Map(),
    request: new Map(),
    job: new Map(),
  };

  constructor(
    private readonly graph: ApplicationGraph,
    private readonly module: ModuleNode,
    private readonly imports: ImportManager,
    private readonly routeValidators?: CollectedCompiledRouteValidators,
    private readonly staticRouteValidators?: GenerateOptions["staticRouteValidators"],
    private readonly omitRuntimeSchemas: boolean = false,
  ) {
    this.pascal = pascalName(module.name);
    if (
      module.providers.some((provider) => (provider.functionalInjects?.length ?? 0) > 0) ||
      module.controllers.some((controller) => (controller.functionalInjects?.length ?? 0) > 0)
    ) {
      throw new Error("SC2012: Compiled DI requires constructor injection; property inject() is not supported.");
    }
    this.injectableAspects = collectModuleWovenAspects(module).filter(
      (aspect) => aspect.deps !== undefined || aspect.diScope !== undefined,
    );
    this.initConfiguredAspectConstants();
    this.initAspectTargetConstants();
  }

  private configuredAspectKey(aspect: AspectRefNode): string {
    return `${aspect.importModule ?? aspect.importPath ?? ""}::${aspect.name}::${canonical(aspect.factoryArgs ?? [])}`;
  }

  /** Hoists module-top-level configured aspect instances once per unique (factory, canonicalArgs) tuple. */
  private initConfiguredAspectConstants(): void {
    const allRefs: AspectRefNode[] = [
      ...(this.module.aspects ?? []),
      ...this.module.controllers.flatMap((c) => c.routes.flatMap((r) => r.aspects ?? [])),
      ...this.module.commands.flatMap((cmd) => cmd.aspects ?? []),
      ...(this.module.jobs ?? []).flatMap((job) => job.aspects ?? []),
    ];
    for (const aspect of allRefs) {
      if (aspect.factoryArgs === undefined) continue;
      const key = this.configuredAspectKey(aspect);
      if (this.configuredAspectVarByKey.has(key)) continue;
      const hash8 = createHash("sha256").update(key).digest("hex").slice(0, 8);
      const varName = `__configuredAspect_${this.pascal}_${camelName(aspect.name)}_${hash8}`;
      const factoryIdent = this.imports.add(aspect.name, aspect.importPath, aspect.importModule);
      const argsCode = aspect.factoryArgs.map((arg) => renderStaticAspectJsonLiteral(arg)).join(", ");
      const isDiAspect = aspect.deps !== undefined || aspect.diScope !== undefined;
      const typeAnnotation = isDiAspect ? "" : ": CompiledAspect";
      this.targetConstantLines.push(`const ${varName}${typeAnnotation} = ${factoryIdent}(${argsCode});`);
      this.configuredAspectVarByKey.set(key, varName);
    }
  }

  private resolveStaticAspectIdent(aspect: AspectRefNode): string {
    if (aspect.factoryArgs !== undefined) {
      const hoisted = this.configuredAspectVarByKey.get(this.configuredAspectKey(aspect));
      if (hoisted) return hoisted;
    }
    return this.imports.add(aspect.name, aspect.importPath, aspect.importModule);
  }

  private injectableAspectsForKind(kind: FactoryKind): AspectRefNode[] {
    return this.injectableAspects.filter(
      (aspect) => factoryOfScope(aspect.diScope ?? "application") === kind,
    );
  }

  private aspectSlotKey(aspect: AspectRefNode): string {
    if (aspect.factoryArgs !== undefined) {
      const hash8 = createHash("sha256").update(this.configuredAspectKey(aspect)).digest("hex").slice(0, 8);
      return `__aspect_${camelName(aspect.name)}_${hash8}`;
    }
    return `__aspect_${camelName(aspect.name)}`;
  }

  /** Pre-freezes zero-allocation static target metadata constants (Metalama meta.Target equivalent). */
  private initAspectTargetConstants(): void {
    const hasModuleAspects = (this.module.aspects?.length ?? 0) > 0;
    const hasAnyAspects = hasModuleAspects
      || this.module.controllers.some((c) => c.routes.some((r) => (r.aspects?.length ?? 0) > 0))
      || this.module.commands.some((cmd) => (cmd.aspects?.length ?? 0) > 0)
      || (this.module.jobs ?? []).some((job) => (job.aspects?.length ?? 0) > 0);
    if (!hasAnyAspects) return;

    const tagsVar = `__aspectModuleTags_${this.pascal}`;
    const emptyTagsVar = `__aspectEmptyTags_${this.pascal}`;
    this.targetConstantLines.push(
      `const ${tagsVar}: readonly string[] = Object.freeze(${JSON.stringify(this.module.tags ?? [])});`,
      `const ${emptyTagsVar}: readonly string[] = Object.freeze([]);`,
    );
    let idx = 0;
    const registerConst = (key: string, fields: string[]): void => {
      const varName = `__aspectTarget_${this.pascal}_${++idx}`;
      this.targetConstantLines.push(
        `const ${varName}: CompiledAspectTargetMeta = Object.freeze({ ${fields.join(", ")} });`,
      );
      this.targetMetaVarByKey.set(key, varName);
    };

    for (const controller of this.module.controllers) {
      for (const route of controller.routes) {
        if (!hasModuleAspects && (route.aspects?.length ?? 0) === 0) continue;
        const fullPath = joinRoutePaths(controller.path, route.path);
        const opName = `${route.method} ${fullPath}`;
        const command = route.command === undefined
          ? undefined
          : this.module.commands.find((c) => c.className === route.command || c.name === route.command);
        const featureTransition = featureTransitionForRoute(this.module, controller, route);
        const featureCommand = featureTransition?.command === undefined
          ? undefined
          : this.module.commands.find(
              (c) => c.className === featureTransition.command || c.name === featureTransition.command,
            );
        const permission = route.permission ?? command?.permission ?? featureCommand?.permission ?? featureTransition?.permission;
        const auth = route.auth ?? (permission === undefined ? "public" : "permission");
        const idempotency = route.idempotency
          ?? command?.idempotency
          ?? featureCommand?.idempotency
          ?? featureTransition?.idempotency
          ?? "none";
        const transaction = command?.transaction
          ?? featureCommand?.transaction
          ?? featureTransition?.transaction
          ?? "none";
        const audit = command?.audit ?? featureTransition?.audit;
        const invalidateTags = route.invalidateTags ?? featureTransition?.invalidateTags;
        const cacheTagsExpr = route.tags && route.tags.length > 0
          ? `Object.freeze(${JSON.stringify(route.tags)})`
          : emptyTagsVar;
        const invalidateTagsExpr = invalidateTags && invalidateTags.length > 0
          ? `Object.freeze(${JSON.stringify(invalidateTags)})`
          : emptyTagsVar;
        const fields: string[] = [
          `kind: "route"`,
          `name: ${JSON.stringify(opName)}`,
          `module: ${JSON.stringify(this.module.name)}`,
          `moduleTags: ${tagsVar}`,
          `controller: ${JSON.stringify(controller.className)}`,
          `handler: ${JSON.stringify(route.handler)}`,
          `httpMethod: ${JSON.stringify(route.method)}`,
          `routePath: ${JSON.stringify(fullPath)}`,
          `auth: ${JSON.stringify(auth)}`,
          ...(permission ? [`permission: ${JSON.stringify(permission)}`] : []),
          `idempotency: ${JSON.stringify(idempotency)}`,
          `transaction: ${JSON.stringify(transaction)}`,
          ...(audit ? [`audit: ${JSON.stringify(audit)}`] : []),
          `cacheTags: ${cacheTagsExpr}`,
          `invalidateTags: ${invalidateTagsExpr}`,
        ];
        const cacheKeyExtractorCode = compileRouteMonomorphicCacheKeyExtractor({
          graph: this.graph,
          module: this.module,
          controller,
          route,
        });
        if (cacheKeyExtractorCode) {
          const cacheKeyVar = `__cacheKey_${this.pascal}_${idx + 1}`;
          this.targetConstantLines.push(`const ${cacheKeyVar} = ${cacheKeyExtractorCode};`);
          fields.push(`compiledCacheKey: ${cacheKeyVar}`);
        }
        registerConst(`route:${opName}`, fields);
      }
    }

    for (const command of this.module.commands) {
      if (!hasModuleAspects && (command.aspects?.length ?? 0) === 0) continue;
      const fields: string[] = [
        `kind: "command"`,
        `name: ${JSON.stringify(command.name)}`,
        `module: ${JSON.stringify(this.module.name)}`,
        `moduleTags: ${tagsVar}`,
        `handler: ${JSON.stringify(command.className)}`,
        ...(command.permission ? [`permission: ${JSON.stringify(command.permission)}`] : []),
        `idempotency: ${JSON.stringify(command.idempotency)}`,
        `transaction: ${JSON.stringify(command.transaction)}`,
        ...(command.audit ? [`audit: ${JSON.stringify(command.audit)}`] : []),
        `cacheTags: ${emptyTagsVar}`,
        `invalidateTags: ${emptyTagsVar}`,
      ];
      registerConst(`command:${command.name}`, fields);
    }

    for (const job of this.module.jobs ?? []) {
      if (!hasModuleAspects && (job.aspects?.length ?? 0) === 0) continue;
      const fields: string[] = [
        `kind: "job"`,
        `name: ${JSON.stringify(job.name)}`,
        `module: ${JSON.stringify(this.module.name)}`,
        `moduleTags: ${tagsVar}`,
        `handler: ${JSON.stringify(job.className)}`,
        `idempotency: ${JSON.stringify(job.idempotency ?? "none")}`,
        `transaction: "none"`,
        `cacheTags: ${emptyTagsVar}`,
        `invalidateTags: ${emptyTagsVar}`,
      ];
      registerConst(`job:${job.name}`, fields);
    }

    if (hasModuleAspects && this.targetMetaVarByKey.size > 0) {
      const mapVar = `__aspectTargetsByKey_${this.pascal}`;
      const mapEntries = [...this.targetMetaVarByKey.entries()].map(
        ([k, v]) => `${JSON.stringify(k)}: ${v}`,
      );
      this.targetConstantLines.push(
        `const ${mapVar}: Readonly<Record<string, CompiledAspectTargetMeta>> = Object.freeze({ ${mapEntries.join(", ")} });`,
      );
      this.moduleTargetsMapVarName = mapVar;
    }
  }

  renderFactories(): string[] {
    const sections: string[] = [
      ...(this.targetConstantLines.length > 0 ? [this.targetConstantLines.join("\n")] : []),
      this.renderServicesFactory(),
    ];
    if (this.hasApplicationLifecycle("init")) {
      sections.push(this.renderApplicationLifecycle("init"));
    }
    if (this.hasApplicationLifecycle("destroy")) {
      sections.push(this.renderApplicationLifecycle("destroy"));
    }
    if (this.hasFactoryContent("request")) {
      sections.push(this.renderScopeFactory("request"));
      sections.push(this.renderScopeDestroyer("request"));
    }
    if (this.hasFactoryContent("job")) {
      sections.push(this.renderScopeFactory("job"));
      sections.push(this.renderScopeDestroyer("job"));
    }
    return sections;
  }

  renderDescriptor(): string {
    const lines: string[] = [
      `{`,
      `  name: ${JSON.stringify(this.module.name)} as const,`,
      `  createServices: create${this.pascal}Services,`,
    ];
    if (this.hasApplicationLifecycle("init")) {
      lines.push(`  initializeServices: initialize${this.pascal}Services,`);
    }
    if (this.hasApplicationLifecycle("destroy")) {
      lines.push(`  destroyServices: destroy${this.pascal}Services,`);
    }
    if (this.hasFactoryContent("request")) {
      lines.push(`  createRequestScope: create${this.pascal}RequestScope,`);
      lines.push(`  destroyRequestScope: destroy${this.pascal}RequestScope,`);
    }
    if (this.hasFactoryContent("job")) {
      lines.push(`  createJobScope: create${this.pascal}JobScope,`);
      lines.push(`  destroyJobScope: destroy${this.pascal}JobScope,`);
    }
    lines.push(`  controllers: ${this.renderControllers()},`);
    if (this.module.controllers.some((controller) => controller.routes.length > 0)) {
      lines.push(`  registerRoutes(register) {`);
      for (let controllerIndex = 0; controllerIndex < this.module.controllers.length; controllerIndex++) {
        const controller = this.module.controllers[controllerIndex];
        if (!controller) continue;
        for (let routeIndex = 0; routeIndex < controller.routes.length; routeIndex++) {
          const route = controller.routes[routeIndex];
          if (!route) continue;
          lines.push(`    register(this.controllers[${controllerIndex}]!, this.controllers[${controllerIndex}]!.routes[${routeIndex}]!, ${JSON.stringify(joinRoutePaths(controller.path, route.path))});`);
        }
      }
      lines.push(`  },`);
    }
    lines.push(`  commands: ${this.renderCommands()},`);
    lines.push(`  jobs: ${this.renderJobs()},`);
    if (this.module.aspects && this.module.aspects.length > 0) {
      lines.push(`  aspects: ${this.renderAspects(this.module.aspects)},`);
      lines.push(`  aspectPipeline: ${this.renderAspectPipeline(this.module.aspects, { boundary: "module", allowUnroll: false })},`);
    }
    lines.push(`}`);
    return lines.join("\n");
  }


  private hasFactoryContent(kind: Exclude<FactoryKind, "services">): boolean {
    return (
      this.module.providers.some((p) => factoryOfScope(p.scope) === kind) ||
      this.module.controllers.some((c) => factoryOfScope(c.scope) === kind) ||
      this.injectableAspectsForKind(kind).length > 0
    );
  }

  private hasApplicationLifecycle(kind: "init" | "destroy"): boolean {
    return this.applicationLifecyclePlan(kind).length > 0;
  }

  private applicationLifecyclePlan(kind: "init" | "destroy"): Array<{ key: string; index?: number }> {
    return lifecyclePlan(this.module, "application", kind);
  }

  private renderApplicationLifecycle(kind: "init" | "destroy"): string {
    const suffix = kind === "init" ? "initialize" : "destroy";
    const helper = kind === "init" ? "initializeServiceInstances" : "destroyServiceInstances";
    return [
      `async function ${suffix}${this.pascal}Services(services: Record<string, unknown>): Promise<void> {`,
      `  await ${helper}(services, ${JSON.stringify(this.applicationLifecyclePlan(kind))});`,
      `}`,
    ].join("\n");
  }

  private renderControllers(): string {
    if (this.module.controllers.length === 0) return "[]";
    const items = this.module.controllers.map((controller) => {
      const routes = controller.routes.map((route) => {
        const command = route.command === undefined ? undefined
          : this.module.commands.find((candidate) => candidate.className === route.command || candidate.name === route.command);
        const featureTransition = featureTransitionForRoute(this.module, controller, route);
        const featureCommand = featureTransition?.command === undefined
          ? undefined
          : this.module.commands.find((candidate) =>
            candidate.className === featureTransition.command || candidate.name === featureTransition.command);
        const permission = route.permission ?? command?.permission ?? featureCommand?.permission ?? featureTransition?.permission;
        const auth = route.auth ?? (permission === undefined ? "public" : "permission");
        const idempotency = route.idempotency
          ?? command?.idempotency
          ?? featureTransition?.idempotency;
        const responseEntries = normalizedResponseEntries(route.responses);
        const hasResponseMap = responseEntries.length > 0;
        const handlerParams = route.handlerParams ?? [];
        const legacyDirect = usesDirectInvoker(controller, route)
          && (this.module.aspects?.length ?? 0) === 0;
        const nativeDirect = classifyNativeRoutePipelineReasons(this.module, controller, route).length === 0;
        const emitDirectInvokers = legacyDirect || nativeDirect;
        const executionModeDirect = nativeDirect;
        const canOmitSchemas = this.omitRuntimeSchemas && this.staticRouteValidators === undefined;
        const fields: string[] = [
          `method: ${JSON.stringify(route.method)}`,
          `path: ${JSON.stringify(route.path)}`,
          `handler: ${JSON.stringify(route.handler)}`,
        ];
        for (const field of ["body", "params", "query", "headers", "cookie"] as const) {
          const symbol = route[field];
          if (symbol) {
            if (canOmitSchemas && this.routeValidators?.isRouteBoundaryStaticallyCovered(controller, route, field)) {
              continue;
            }
            const local = this.imports.add(symbol, controller.schemaImports?.[symbol]);
            fields.push(`${field}: ${local}`);
          }
        }
        if (hasResponseMap) {
          const responseFields = responseEntries.map(([status, symbol]) => {
            if (canOmitSchemas) {
              const coverage = this.routeValidators?.classifyRouteResponseSelectorCoverage(controller, route, status, symbol);
              if (coverage === "static") return `${JSON.stringify(status)}: true`;
              if (coverage === "opaque") return `${JSON.stringify(status)}: {}`;
            }
            const local = this.imports.add(symbol, controller.schemaImports?.[symbol]);
            return `${JSON.stringify(status)}: ${local}`;
          });
          fields.push(`responses: { ${responseFields.join(", ")} }`);
        }
        if (route.ndjson) {
          if (canOmitSchemas && this.routeValidators?.isRouteBoundaryStaticallyCovered(controller, route, "ndjson")) {
            fields.push(`ndjson: ${route.schemaKinds?.ndjson === "opaque" ? "{}" : "true"}`);
          } else {
            const local = this.imports.add(route.ndjson, controller.schemaImports?.[route.ndjson]);
            fields.push(`ndjson: ${local}`);
          }
        }
        if (typeof route.sse === "string") {
          if (canOmitSchemas && this.routeValidators?.isRouteBoundaryStaticallyCovered(controller, route, "sse")) {
            fields.push(`sse: ${route.schemaKinds?.sse === "opaque" ? "{}" : "true"}`);
          } else {
            const local = this.imports.add(route.sse, controller.schemaImports?.[route.sse]);
            fields.push(`sse: ${local}`);
          }
        } else if (route.sse && typeof route.sse === "object") {
          const sseFields = Object.entries(route.sse)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([eventName, symbol]) => {
              if (canOmitSchemas) {
                const coverage = this.routeValidators?.classifyRouteSseEventCoverage(controller, route, eventName, symbol);
                if (coverage === "static") return `${JSON.stringify(eventName)}: true`;
                if (coverage === "opaque") return `${JSON.stringify(eventName)}: {}`;
              }
              const local = this.imports.add(symbol, controller.schemaImports?.[symbol]);
              return `${JSON.stringify(eventName)}: ${local}`;
            });
          fields.push(`sse: { ${sseFields.join(", ")} }`);
        }
        if (this.staticRouteValidators !== undefined) {
          const registry = this.imports.add(
            this.staticRouteValidators.exportName,
            this.staticRouteValidators.importPath,
          );
          const validatorFields: string[] = [];
          for (const field of ["body", "params", "query", "headers", "cookie"] as const) {
            const symbol = route[field];
            if (!symbol) continue;
            const key = JSON.stringify(symbol);
            validatorFields.push(`...(${registry}[${key}] ? { ${field}: ${registry}[${key}] } : {})`);
          }
          if (hasResponseMap) {
            const responseValidators = responseEntries.map(([status, symbol]) => {
              const key = JSON.stringify(symbol);
              return `...(${registry}[${key}] ? { ${JSON.stringify(status)}: ${registry}[${key}] } : {})`;
            });
            validatorFields.push(`responses: { ${responseValidators.join(", ")} }`);
          }
          if (route.ndjson) {
            const key = JSON.stringify(route.ndjson);
            validatorFields.push(`...(${registry}[${key}] ? { ndjson: ${registry}[${key}] } : {})`);
          }
          if (typeof route.sse === "string") {
            const key = JSON.stringify(route.sse);
            validatorFields.push(`...(${registry}[${key}] ? { sse: ${registry}[${key}] } : {})`);
          } else if (route.sse && typeof route.sse === "object") {
            const sseValidators = Object.entries(route.sse)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([eventName, symbol]) => {
                const key = JSON.stringify(symbol);
                return `...(${registry}[${key}] ? { ${JSON.stringify(eventName)}: ${registry}[${key}] } : {})`;
              });
            validatorFields.push(`sse: { ${sseValidators.join(", ")} }`);
          }
          if (validatorFields.length > 0) {
            fields.push(`validators: { ${validatorFields.join(", ")} }`);
          }
        }
        if (route.effect !== undefined) {
          fields.push(`effect: ${JSON.stringify(route.effect)}`);
        }
        if (route.effectMode !== undefined) fields.push(`effectMode: ${JSON.stringify(route.effectMode)}`);
        if (idempotency !== undefined) {
          fields.push(`idempotency: ${JSON.stringify(idempotency)}`);
        }
        if (permission !== undefined) {
          fields.push(`permission: ${JSON.stringify(permission)}`);
        }
        fields.push(`auth: ${JSON.stringify(auth)}`);
        if (route.command) fields.push(`command: ${JSON.stringify(route.command)}`);
        if (route.guards && route.guards.length > 0) {
          fields.push(`guards: ${JSON.stringify(route.guards)}`);
        }
        if (route.canMatch && route.canMatch.length > 0) {
          fields.push(`canMatch: ${JSON.stringify(route.canMatch)}`);
        }
        if (route.canDeactivate && route.canDeactivate.length > 0) {
          fields.push(`canDeactivate: ${JSON.stringify(route.canDeactivate)}`);
        }
        if (route.resolvers && Object.keys(route.resolvers).length > 0) {
          fields.push(`resolvers: ${JSON.stringify(route.resolvers)}`);
        }
        if (route.redirectTo) {
          fields.push(`redirectTo: ${JSON.stringify(route.redirectTo)}`);
        }
        if (route.pathMatch) {
          fields.push(`pathMatch: ${JSON.stringify(route.pathMatch)}`);
        }
        if (route.paramTransforms && Object.keys(route.paramTransforms).length > 0) {
          fields.push(`paramTransforms: ${JSON.stringify(route.paramTransforms)}`);
        }
        if (route.paramDefaults && Object.keys(route.paramDefaults).length > 0) {
          fields.push(`paramDefaults: ${JSON.stringify(route.paramDefaults)}`);
        }
        if (route.queryTransforms && Object.keys(route.queryTransforms).length > 0) {
          fields.push(`queryTransforms: ${JSON.stringify(route.queryTransforms)}`);
        }
        if (route.queryDefaults && Object.keys(route.queryDefaults).length > 0) {
          fields.push(`queryDefaults: ${JSON.stringify(route.queryDefaults)}`);
        }
        if (route.title) {
          fields.push(`title: ${JSON.stringify(route.title)}`);
        }
        if (route.data && Object.keys(route.data).length > 0) {
          fields.push(`data: ${JSON.stringify(route.data)}`);
        }
        if (route.aspects && route.aspects.length > 0) {
          const routeOpKey = `route:${route.method} ${joinRoutePaths(controller.path, route.path)}`;
          const routeTargetVar = this.targetMetaVarByKey.get(routeOpKey);
          fields.push(`aspects: ${this.renderAspects(route.aspects)}`);
          fields.push(
            `aspectPipeline: ${this.renderAspectPipeline(route.aspects, {
              boundary: "route",
              ...(routeTargetVar ? { targetVar: routeTargetVar } : {}),
              allowUnroll: command === undefined,
            })}`,
          );
        }
        const invokerArgs = handlerParams.map((hp) => {
          if (hp.kind === "param") {
            const accessor = `req.params?.[${JSON.stringify(hp.bindingName ?? hp.name)}]`;
            const fallback = hp.default !== undefined ? JSON.stringify(hp.default) : "undefined";
            if (hp.transform === "number") {
              return `(${accessor} !== undefined ? Number(${accessor}) : ${fallback})`;
            }
            if (hp.transform === "boolean") {
              return `(${accessor} !== undefined ? Boolean(${accessor}) : ${fallback})`;
            }
            if (hp.transform === "string") {
              return `(${accessor} !== undefined ? String(${accessor}) : ${fallback})`;
            }
            return `(${accessor} !== undefined ? ${accessor} : ${fallback})`;
          }
          if (hp.kind === "query") {
            if (hp.bindingName === undefined) {
              return "(req.query ?? {})";
            }
            const accessor = `req.query?.[${JSON.stringify(hp.bindingName)}]`;
            const fallback = hp.default !== undefined ? JSON.stringify(hp.default) : "undefined";
            if (hp.transform === "number") {
              return `(${accessor} !== undefined ? Number(${accessor}) : ${fallback})`;
            }
            if (hp.transform === "boolean") {
              return `(${accessor} !== undefined ? Boolean(${accessor}) : ${fallback})`;
            }
            if (hp.transform === "string") {
              return `(${accessor} !== undefined ? String(${accessor}) : ${fallback})`;
            }
            return `(${accessor} !== undefined ? ${accessor} : ${fallback})`;
          }
          if (hp.kind === "body") return "req.body";
          if (hp.kind === "headers") return hp.bindingName === undefined
            ? "req.headers" : `req.headers?.[${JSON.stringify(hp.bindingName.toLowerCase())}]`;
          if (hp.kind === "cookie") return hp.bindingName === undefined
            ? "req.cookie" : `req.cookie?.[${JSON.stringify(hp.bindingName)}]`;
          if (hp.kind === "context") return "(req.context ?? req)";
          return "undefined";
        });
        const hasAnalyzedParams = route.handlerParams !== undefined || controller.file !== undefined;
        if (hasAnalyzedParams) {
          const hasUnknownBinding = handlerParams.some((parameter) => parameter.kind === "unknown");
          if (!hasUnknownBinding) {
            const inputFields = [...new Set(handlerParams.map((parameter) => parameter.kind)
              .filter((kind) => kind !== "unknown")
              .map((kind) => kind === "param" ? "params" : kind))];
            fields.push(`inputFields: ${JSON.stringify(inputFields)}`);
          }
        }
        const callArgs = invokerArgs.length > 0 ? invokerArgs.join(", ") : "req";
        fields.push(
          `invoker: (ctrl: unknown, req: { params?: Record<string, unknown>; query?: Record<string, unknown>; body?: unknown; headers?: Record<string, unknown>; cookie?: Record<string, unknown>; context?: unknown }) => { ` +
          `if (!isRecord(ctrl)) throw new TypeError("Route controller is not an object"); ` +
          `const handler = ctrl[${JSON.stringify(route.handler)}]; ` +
          `if (!isFunction(handler)) throw new TypeError("Route handler ${route.handler} is not callable"); ` +
          `return handler.call(ctrl, ${callArgs}); }`,
        );
        if (emitDirectInvokers) {
          const canDevirtualizeControllerMethod =
            controller.importPath !== undefined
            && /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(route.handler);
          const ctrlClassIdent = canDevirtualizeControllerMethod
            ? this.imports.add(controller.className, controller.importPath)
            : undefined;
          const typedReceiverExpr = ctrlClassIdent !== undefined
            ? `(ctrl as unknown as InstanceType<typeof ${ctrlClassIdent}>)`
            : undefined;
          const castMethodArg = (expr: string, paramIndex: number): string =>
            ctrlClassIdent !== undefined
              ? `(${expr}) as Parameters<InstanceType<typeof ${ctrlClassIdent}>[${JSON.stringify(route.handler)}]>[${paramIndex}]`
              : expr;

          const directArgs = invokerArgs.map((argument) => argument.replaceAll("req.", "context.").replaceAll("req)", "context)"));
          const directCallArgs = directArgs.length > 0 ? directArgs.join(", ") : "";
          const directContext = directArgs.length > 0
            ? "const context = ctx as { params?: Record<string, unknown>; query?: Record<string, unknown>; body?: unknown; headers?: Record<string, unknown>; cookie?: Record<string, unknown>; context?: unknown }; "
            : "";
          fields.push(
            `directInvoker: (ctrl: unknown, ctx: unknown) => { ` +
            `if (!isRecord(ctrl)) throw new TypeError("Route controller is not an object"); ` +
            `const handler = ctrl[${JSON.stringify(route.handler)}]; ` +
            `if (!isFunction(handler)) throw new TypeError("Route handler ${route.handler} is not callable"); ` +
            `${directContext}return handler.call(ctrl, ${directCallArgs}); }`,
          );
          if (typedReceiverExpr !== undefined && hasAnalyzedParams && !handlerParams.some((hp) => hp.kind === "unknown")) {
            const typedFastArgs = directArgs.map((argExpr, idx) => castMethodArg(argExpr, idx)).join(", ");
            fields.push(
              `directInvokerFast: (ctrl: Record<string, unknown>, _handler: (...args: unknown[]) => unknown, ctx: unknown) => { ` +
              `${directContext}return ${typedReceiverExpr}.${route.handler}(${typedFastArgs}); }`,
            );
          } else {
            fields.push(
              `directInvokerFast: (ctrl: Record<string, unknown>, handler: (...args: unknown[]) => unknown, ctx: unknown) => { ` +
              `${directContext}return handler.call(ctrl, ${directCallArgs}); }`,
            );
          }
          if (hasAnalyzedParams && handlerParams.length === 0) {
            if (typedReceiverExpr !== undefined) {
              fields.push(`directInvokerZeroArg: (ctrl: Record<string, unknown>, _handler: () => unknown) => ${typedReceiverExpr}.${route.handler}()`);
            } else {
              fields.push(`directInvokerZeroArg: (ctrl: Record<string, unknown>, handler: () => unknown) => handler.call(ctrl)`);
            }
          } else if (hasAnalyzedParams && handlerParams.length > 0 && !handlerParams.some((hp) => hp.kind === "unknown")) {
            const hasContextPositionalParam = handlerParams.some((hp) => hp.kind === "context");
            const positionalReqCtxParam = hasContextPositionalParam ? ", requestContext?: unknown" : "";
            const positionalArgs = handlerParams.map((hp) => {
              if (hp.kind === "param") {
                const accessor = `params[${JSON.stringify(hp.bindingName ?? hp.name)}]`;
                const fallback = hp.default !== undefined ? JSON.stringify(hp.default) : "undefined";
                if (hp.transform === "number") return `(${accessor} !== undefined ? Number(${accessor}) : ${fallback})`;
                if (hp.transform === "boolean") return `(${accessor} !== undefined ? Boolean(${accessor}) : ${fallback})`;
                if (hp.transform === "string") return `(${accessor} !== undefined ? String(${accessor}) : ${fallback})`;
                return `(${accessor} !== undefined ? ${accessor} : ${fallback})`;
              }
              if (hp.kind === "query") {
                if (hp.bindingName === undefined) return "query";
                const accessor = `query[${JSON.stringify(hp.bindingName)}]`;
                const fallback = hp.default !== undefined ? JSON.stringify(hp.default) : "undefined";
                if (hp.transform === "number") return `(${accessor} !== undefined ? Number(${accessor}) : ${fallback})`;
                if (hp.transform === "boolean") return `(${accessor} !== undefined ? Boolean(${accessor}) : ${fallback})`;
                if (hp.transform === "string") return `(${accessor} !== undefined ? String(${accessor}) : ${fallback})`;
                return `(${accessor} !== undefined ? ${accessor} : ${fallback})`;
              }
              if (hp.kind === "body") return "body";
              if (hp.kind === "headers") {
                return hp.bindingName === undefined ? "headers" : `headers[${JSON.stringify(hp.bindingName.toLowerCase())}]`;
              }
              if (hp.kind === "cookie") {
                return hp.bindingName === undefined ? "cookie" : `cookie[${JSON.stringify(hp.bindingName)}]`;
              }
              if (hp.kind === "context") return "requestContext";
              return "undefined";
            });
            if (typedReceiverExpr !== undefined) {
              const typedPosArgs = positionalArgs.map((argExpr, idx) => castMethodArg(argExpr, idx)).join(", ");
              fields.push(`directInvokerPositional: (ctrl: Record<string, unknown>, _handler: (...args: unknown[]) => unknown, params: Record<string, unknown>, query: Record<string, unknown>, headers: Record<string, unknown>, cookie: Record<string, unknown>, body: unknown${positionalReqCtxParam}) => ${typedReceiverExpr}.${route.handler}(${typedPosArgs})`);
            } else {
              fields.push(`directInvokerPositional: (ctrl: Record<string, unknown>, handler: (...args: unknown[]) => unknown, params: Record<string, unknown>, query: Record<string, unknown>, headers: Record<string, unknown>, cookie: Record<string, unknown>, body: unknown${positionalReqCtxParam}) => handler.call(ctrl, ${positionalArgs.join(", ")})`);
            }
            const paramsSchemaOmitted = canOmitSchemas
              && Boolean(route.params && this.routeValidators?.isRouteBoundaryStaticallyCovered(controller, route, "params"));
            if (
              handlerParams.some((hp) => hp.kind === "param")
              && !hasContextPositionalParam
              && (!paramsSchemaOmitted || this.routeValidators?.isPureZeroCoerceStringParams(controller, route) === true)
            ) {
              fields.push("positionalParamsScalarOnly: true");
            }
          }
        }
        fields.push(executionModeDirect ? 'executionMode: "direct"' : 'executionMode: "pipeline"');
        if (route.contract !== undefined) {
          fields.push(`contract: ${JSON.stringify(route.contract)}`);
        }
        if (route.parse === "none") fields.push('parse: "none"');
        if (route.allowDeleteBody === true) fields.push("allowDeleteBody: true");
        if (route.schemaKinds !== undefined && Object.keys(route.schemaKinds).length > 0) {
          fields.push(`schemaKinds: ${JSON.stringify(route.schemaKinds)}`);
        }
        if (route.nativeResponse === true) {
          fields.push("nativeResponse: true");
        }
        if (this.staticRouteValidators === undefined) {
          const validatorsProperty = this.routeValidators?.renderRouteValidatorsProperty(controller, route);
          if (validatorsProperty) {
            fields.push(validatorsProperty);
          }
          const decodersProperty = this.routeValidators?.renderRouteDecodersProperty(controller, route);
          if (decodersProperty) {
            fields.push(decodersProperty);
          }
          const serializersProperty = this.routeValidators?.renderRouteSerializersProperty(controller, route);
          if (serializersProperty) {
            fields.push(serializersProperty);
          }
        }
        return `{ ${fields.join(", ")} }`;
      });
      return [
        `{`,
        `  path: ${JSON.stringify(controller.path)},`,
        `  serviceKey: ${JSON.stringify(camelName(controller.className))},`,
        `  scope: ${JSON.stringify(controller.scope)},`,
        `  routes: [${routes.join(", ")}],`,
        `}`,
      ].join("\n");
    });
    return `[${items.map((item) => `\n${indent(item, 2)}`).join(",")}\n]`;
  }

  private renderCommands(): string {
    if (this.module.commands.length === 0) return "[]";
    return `[${this.module.commands.map((command) => {
      const fields = [
        `className: ${JSON.stringify(command.className)}`,
        `name: ${JSON.stringify(command.name)}`,
        `permission: ${JSON.stringify(command.permission ?? "")}`,
        `transaction: ${JSON.stringify(command.transaction)}`,
        ...(command.audit ? [`audit: ${JSON.stringify(command.audit)}`] : []),
        `idempotency: ${JSON.stringify(command.idempotency)}`,
        ...(command.tenantScope ? [`tenantScope: ${JSON.stringify(command.tenantScope)}`] : []),
        ...(command.rpc ? [`rpc: ${JSON.stringify(command.rpc)}`] : []),
        ...(command.branchesFallback ? [`branchesFallback: ${JSON.stringify(command.branchesFallback)}`] : []),
        ...(command.branches && command.branches.length > 0
          ? [`branches: ${JSON.stringify(command.branches)}`]
          : []),
        ...(command.standalone ? ["standalone: true"] : []),
        ...(command.aspects && command.aspects.length > 0
          ? [
              `aspects: ${this.renderAspects(command.aspects)}`,
              `aspectPipeline: ${this.renderAspectPipeline(command.aspects, {
                boundary: "command",
                ...(this.targetMetaVarByKey.get(`command:${command.name}`) ? { targetVar: this.targetMetaVarByKey.get(`command:${command.name}`)! } : {}),
                allowUnroll: false,
              })}`,
            ]
          : []),
      ];
      return `{ ${fields.join(", ")} }`;
    }).join(", ")}]`;
  }

  private renderJobs(): string {
    const jobs = this.module.jobs ?? [];
    if (jobs.length === 0) return "[]";
    return `[${jobs.map((job) => {
      const fields = [
        `className: ${JSON.stringify(job.className)}`,
        `name: ${JSON.stringify(job.name)}`,
        `serviceKey: ${JSON.stringify(job.serviceKey)}`,
        `scope: ${JSON.stringify(job.scope)}`,
      ];
      const canOmitJobSchemas = this.omitRuntimeSchemas && this.staticRouteValidators === undefined;
      for (const field of ["input", "output"] as const) {
        const symbol = job[field];
        if (symbol) {
          if (canOmitJobSchemas && this.routeValidators?.isJobBoundaryStaticallyCovered(job, field)) {
            continue;
          }
          const local = this.imports.add(symbol, job.schemaImports?.[symbol]);
          fields.push(`${field}: ${local}`);
        }
      }
      if (job.schemaKinds !== undefined && Object.keys(job.schemaKinds).length > 0) {
        fields.push(`schemaKinds: ${JSON.stringify(job.schemaKinds)}`);
      }
      if (this.staticRouteValidators === undefined) {
        const jobValidatorsProp = this.routeValidators?.renderJobValidatorsProperty(job);
        if (jobValidatorsProp) {
          fields.push(jobValidatorsProp);
        }
      }
      if (job.mode !== undefined) fields.push(`mode: ${JSON.stringify(job.mode)}`);
      if (job.timeoutSec !== undefined) fields.push(`timeoutSec: ${job.timeoutSec}`);
      if (job.maxAttempts !== undefined) fields.push(`maxAttempts: ${job.maxAttempts}`);
      if (job.idempotency !== undefined) fields.push(`idempotency: ${JSON.stringify(job.idempotency)}`);
      if (job.tenantScope !== undefined) fields.push(`tenantScope: ${JSON.stringify(job.tenantScope)}`);
      if (job.aspects && job.aspects.length > 0) {
        const jobTargetVar = this.targetMetaVarByKey.get(`job:${job.name}`);
        fields.push(`aspects: ${this.renderAspects(job.aspects)}`);
        fields.push(
          `aspectPipeline: ${this.renderAspectPipeline(job.aspects, {
            boundary: "job",
            ...(jobTargetVar ? { targetVar: jobTargetVar } : {}),
            allowUnroll: true,
          })}`,
        );
      }
      return `{ ${fields.join(", ")}, }`;
    }).join(", ")}]`;
  }

  private renderAspects(aspects: Array<AspectRefNode>): string {
    return `[${aspects.map((aspect) => this.resolveStaticAspectIdent(aspect)).join(", ")}]`;
  }

  private renderAspectPipeline(
    aspects: readonly AspectRefNode[],
    options: {
      readonly boundary: "module" | "route" | "command" | "job";
      readonly targetVar?: string;
      readonly allowUnroll?: boolean;
    } = { boundary: "module" },
  ): string {
    const lines: string[] = [`async (context, next, observe) => {`];
    const callTargets: string[] = [];
    for (let index = 0; index < aspects.length; index++) {
      const aspect = aspects[index]!;
      const importedIdent = this.resolveStaticAspectIdent(aspect);
      if (aspect.deps !== undefined || aspect.diScope !== undefined) {
        const bagExpr = aspect.diScope === "request" || aspect.diScope === "job"
          ? "context.scope"
          : "context.services";
        const resolvedVar = `__diAspect${index}`;
        lines.push(
          `  const ${resolvedVar} = resolveCompiledAspect(${bagExpr}, ${JSON.stringify(this.aspectSlotKey(aspect))}, ${importedIdent});`,
        );
        callTargets.push(resolvedVar);
      } else {
        callTargets.push(importedIdent);
      }
    }

    const canUnroll =
      options.allowUnroll === true
      && aspects.length > 0
      && aspects.every((aspect) => aspect.effectKind === "observer" || aspect.effectKind === "guard");

    if (canUnroll) {
      let unrolledExpr = "next()";
      for (let index = aspects.length - 1; index >= 0; index--) {
        const fnIdent = callTargets[index]!;
        unrolledExpr = `${fnIdent}(context, async () => ${unrolledExpr})`;
      }
      lines.push(`  if (observe === undefined && context.kind !== "command") {`);
      if (options.targetVar) {
        lines.push(
          `    if (context.target === undefined) { if (!Object.isFrozen(context)) { context.target = ${options.targetVar}; } else { context = { ...context, target: ${options.targetVar} }; } }`,
        );
      }
      lines.push(`    return await ${unrolledExpr};`, `  }`);
    }

    if (options.targetVar) {
      lines.push(
        `  context = Object.freeze(context.target === undefined ? { ...context, target: ${options.targetVar} } : { ...context });`,
      );
    } else if (options.boundary === "module" && this.moduleTargetsMapVarName) {
      lines.push(
        `  const __resolvedTarget = context.target ?? ${this.moduleTargetsMapVarName}[context.kind + ":" + context.name];`,
        `  context = Object.freeze(context.target === undefined && __resolvedTarget !== undefined ? { ...context, target: ${options.targetVar ?? "__resolvedTarget"} } : { ...context });`,
      );
    } else {
      lines.push(`  context = Object.freeze({ ...context });`);
    }

    lines.push(`  const step${aspects.length} = () => Promise.resolve().then(next);`);
    for (let index = aspects.length - 1; index >= 0; index--) {
      const aspect = aspects[index];
      if (!aspect) continue;
      const callTarget = callTargets[index]!;
      const stage = JSON.stringify(`aspect[${index}]:${aspect.name}`);
      lines.push(
        `  const step${index} = () => compiledAspectStep(context, step${index + 1}, (step${index + 1}) => observeCompiledAspect(observe, ${stage}, () => ${callTarget}(context, step${index + 1})));`,
      );
    }
    lines.push(`  return await step0();`, `}`);
    return lines.join("\n");
  }

  private renderServicesFactory(): string {
    return [
      `function create${this.pascal}Services(`,
      `  deps: Record<string, unknown>,`,
      `  imported: Record<string, Record<string, unknown>>,`,
      `) {`,
      indent(this.renderFactoryBody("services"), 2),
      `}`,
    ].join("\n");
  }

  private renderScopeFactory(kind: "request" | "job"): string {
    const suffix = kind === "request" ? "RequestScope" : "JobScope";
    return [
      `async function create${this.pascal}${suffix}(`,
      `  services: Record<string, unknown>,`,
      `  ctx: unknown,`,
      `  imported: Record<string, Record<string, unknown>> = {},`,
      `): Promise<Record<string, unknown>> {`,
      `  const scope: Record<string, unknown> = {};`,
      `  try {`,
      indent(this.renderFactoryBody(kind, true), 4),
      `  } catch (error) {`,
      `    try {`,
      `      await destroy${this.pascal}${suffix}(scope);`,
      `    } catch (cleanupError) {`,
      `      console.error("supacloud: ${kind} scope rollback failed for ${this.module.name}", cleanupError);`,
      `    }`,
      `    throw error;`,
      `  }`,
      `}`,
    ].join("\n");
  }

  private renderScopeDestroyer(kind: "request" | "job"): string {
    const suffix = kind === "request" ? "RequestScope" : "JobScope";
    const plan = lifecyclePlan(this.module, kind, "destroy");
    return [
      `async function destroy${this.pascal}${suffix}(scope: Record<string, unknown>): Promise<void> {`,
      `  await destroyScopeInstances(scope, ${JSON.stringify(plan)});`,
      `}`,
    ].join("\n");
  }

  /** Factory function body: instantiates providers and controllers for this scope in dependency topological order. */
  private renderFactoryBody(kind: FactoryKind, scoped = false): string {
    const providers = orderProviders(
      this.module.providers.filter((p) => factoryOfScope(p.scope) === kind),
    );
    const controllers = this.module.controllers.filter(
      (c) => factoryOfScope(c.scope) === kind,
    );

    const lines: string[] = [];
    const returns = new Map<string, string>();
    const multiGroups = new Map<string, string[]>();

    for (const provider of providers) {
      if (provider.multi) {
        const emitted = this.emitProvider(provider, kind, true);
        if (emitted.constLine) lines.push(emitted.constLine);
        if (scoped) {
          lines.push(
            `scope[${JSON.stringify(emitted.key)}] = [...(isUnknownArray(scope[${JSON.stringify(emitted.key)}]) ? scope[${JSON.stringify(emitted.key)}] : []), ${emitted.expr}];`,
          );
        }
        const list = multiGroups.get(emitted.key) ?? [];
        list.push(emitted.expr);
        multiGroups.set(emitted.key, list);
        if (providers.filter(item => item.token === provider.token).at(-1) === provider) {
          const local = this.localVar(provider.token, kind);
          lines.push(`const ${local} = [${list.join(", ")}];`);
          returns.set(emitted.key, local);
          if (scoped) lines.push(`scope[${JSON.stringify(emitted.key)}] = ${local};`);
        }
      } else {
        const emitted = this.emitProvider(provider, kind, false);
        if (emitted.constLine) lines.push(emitted.constLine);
        if (scoped) {
          lines.push(`scope[${JSON.stringify(emitted.key)}] = ${emitted.expr};`);
        }
        returns.set(emitted.key, emitted.expr);
      }
    }
    for (const controller of controllers) {
      const emitted = this.emitController(controller, kind);
      lines.push(emitted.constLine);
      if (scoped) {
        lines.push(`scope[${JSON.stringify(emitted.key)}] = ${emitted.expr};`);
      }
      returns.set(emitted.key, emitted.expr);
    }
    const aspectSlotEntries: Array<[string, string]> = [];
    for (const aspect of this.injectableAspectsForKind(kind)) {
      const aspectIdent = this.resolveStaticAspectIdent(aspect);
      const args = (aspect.deps ?? [])
        .map((dep, index) =>
          this.typedDepExpr(
            dep,
            kind,
            dependencyFlags({ dependencyOptions: aspect.dependencyOptions }, dep, index),
            `Parameters<typeof ${aspectIdent}["instantiate"]>[${index}]`,
          ),
        )
        .join(", ");
      const slotKey = this.aspectSlotKey(aspect);
      const local = this.localVar(slotKey, kind);
      lines.push(`const ${local} = ${aspectIdent}.instantiate(${args});`);
      if (scoped) {
        lines.push(`Object.defineProperty(scope, ${JSON.stringify(slotKey)}, { value: ${local} });`);
      } else {
        aspectSlotEntries.push([slotKey, local]);
      }
    }
    if (scoped) {
      lines.push(`return scope;`);
      return lines.join("\n");
    }
    // Scoped factories retain the platform binding privately without exposing it
    // as a provider or an enumerable service property.
    const entries = [...returns.entries()].map(([key, expr]) =>
      key === expr ? key : `${key}: ${expr}`,
    );
    const borrowed = new Set<string>();
    for (const owner of [...this.module.providers, ...this.module.controllers].filter(item => item.scope !== "application")) {
      for (const [index, token] of owner.deps.entries()) {
        const resolution = resolveDependency(this.graph, this.module, token, owner.scope, dependencyFlags(owner, token, index));
        const key = camelName(token);
        if (resolution.kind === "external" && !returns.has(key)) borrowed.add(key);
      }
    }
    for (const aspect of this.injectableAspects.filter((item) => (item.diScope ?? "application") !== "application")) {
      const scope = aspect.diScope ?? "application";
      for (const [index, token] of (aspect.deps ?? []).entries()) {
        const resolution = resolveDependency(
          this.graph,
          this.module,
          token,
          scope,
          dependencyFlags({ dependencyOptions: aspect.dependencyOptions }, token, index),
        );
        const key = camelName(token);
        if (resolution.kind === "external" && !returns.has(key)) borrowed.add(key);
      }
    }
    const nonEnumerableDescriptors: string[] = [
      ...[...borrowed].map(key => `${JSON.stringify(key)}: { value: deps[${JSON.stringify(key)}] }`),
      ...aspectSlotEntries.map(([slotKey, localExpr]) => `${JSON.stringify(slotKey)}: { value: ${localExpr} }`),
    ];
    if (nonEnumerableDescriptors.length > 0) {
      lines.push(`return retainPlatformDependencies(Object.defineProperties({ ${entries.join(", ")} }, { ${nonEnumerableDescriptors.join(", ")} }), deps);`);
    } else {
      lines.push(`return retainPlatformDependencies({ ${entries.join(", ")} }, deps);`);
    }
    return lines.join("\n");
  }

  private emitProvider(
    provider: ProviderNode,
    kind: FactoryKind,
    isMulti = false,
  ): { constLine?: string; key: string; expr: string } {
    const key = camelName(provider.token);
    switch (provider.kind) {
      case "class": {
        const useClass = this.imports.add(provider.useClass ?? provider.token, provider.importPath, provider.importModule);
        const args = provider.deps
          .map((dep, index) => this.typedDepExpr(dep, kind, this.depOptions(provider, dep, index), `ConstructorParameters<typeof ${useClass}>[${index}]`))
          .join(", ");
        const local = this.localVar(isMulti ? `multiItem${++this.multiInstance}` : provider.token, kind);
        return {
          constLine: `const ${local} = new ${useClass}(${args});`,
          key,
          expr: local,
        };
      }
      case "value": {
        const expr = provider.importPath || provider.importModule
          ? this.imports.add(provider.useValueExpr ?? "undefined", provider.importPath, provider.importModule)
          : (provider.useValueExpr ?? "undefined");
        const local = this.localVar(isMulti ? `multiItem${++this.multiInstance}` : provider.token, kind);
        return { constLine: `const ${local} = ${expr};`, key, expr: local };
      }
      case "factory": {
        if (provider.tokenKind === "injection-token" && !provider.useFactoryName) {
          const tokenIdent = this.imports.add(provider.token, provider.importPath, provider.importModule);
          const local = this.localVar(isMulti ? `multiItem${++this.multiInstance}` : provider.token, kind);
          const constLine = `const ${local} = resolveFactoryValue(${tokenIdent});`;
          return { constLine, key, expr: local };
        }
        const factory = this.imports.add(provider.useFactoryName ?? "", provider.importPath, provider.importModule);
        const args = provider.deps
          .map((dep, index) => this.typedDepExpr(dep, kind, this.depOptions(provider, dep, index), `Parameters<typeof ${factory}>[${index}]`))
          .join(", ");
        const local = this.localVar(isMulti ? `multiItem${++this.multiInstance}` : provider.token, kind);
        return { constLine: `const ${local} = ${factory}(${args});`, key, expr: local };
      }
      case "existing": {
        // Alias provider: does not create a new instance, directly references target expression.
        return {
          key,
          expr: this.depExpr(
            provider.useExisting ?? provider.token,
            kind,
            this.depOptions(provider, provider.useExisting ?? provider.token),
          ),
        };
      }
    }
  }

  private emitController(
    controller: ControllerNode,
    kind: FactoryKind,
  ): { constLine: string; key: string; expr: string } {
    const className = this.imports.add(controller.className, controller.importPath);
    const args = controller.deps
      .map((dep, index) => this.typedDepExpr(dep, kind, this.depOptions(controller, dep, index), `ConstructorParameters<typeof ${className}>[${index}]`))
      .join(", ");
    const key = camelName(controller.className);
    const local = this.localVar(controller.className, kind);
    return {
      constLine: `const ${local} = new ${className}(${args});`,
      key,
      expr: local,
    };
  }

  /** Token -> local variable name in factory (camelCase, suffixed with digits on conflict). */
  private localVar(token: string, kind: FactoryKind): string {
    const locals = this.locals[kind];
    const existing = locals.get(token);
    if (existing) return existing;
    const base = camelName(token);
    let local = base;
    let counter: number = 2;
    while ([...locals.values()].includes(local)) {
      local = `${base}${counter}`;
      counter += 1;
    }
    locals.set(token, local);
    return local;
  }

  /**
   * Dependency resolution order:
   * Provider instantiated in current factory > Module application services (services.<key>) >
   * Services exported by imported modules (imported.<module>.<key>, accessed via services param in
   * request/job factories) > Platform deps (deps.<camelName>).
   */
  private depOptions(node: ProviderNode | ControllerNode, token: string, index = 0) {
    return dependencyFlags(node, token, index);
  }

  private typedDepExpr(
    token: string,
    kind: FactoryKind,
    options: { optional?: boolean; self?: boolean; skipSelf?: boolean; host?: boolean },
    type: string,
  ): string {
    const expression = this.depExpr(token, kind, options);
    // Only erased runtime bags need a boundary assertion. Locally constructed
    // providers keep their inferred type so incorrect DI wiring still fails tsc.
    const localProvider = this.module.providers.find((provider) =>
      this.locals[kind].get(provider.token) === expression);
    if (expression === "undefined" || expression === "null" || (localProvider &&
      !(localProvider.kind === "factory" && !localProvider.useFactoryName))) return expression;
    return `${expression} as ${type}`;
  }

  private depExpr(
    token: string,
    kind: FactoryKind,
    options: { optional?: boolean; self?: boolean; skipSelf?: boolean; host?: boolean } = {},
  ): string {
    const scope = kind === "services" ? "application" : kind;
    const resolution = resolveDependency(this.graph, this.module, token, scope, options);
    const read = (bag: string, resolvedToken = token, optional = options.optional === true) =>
      `readCompiledDependency(${bag}, ${JSON.stringify(camelName(resolvedToken))}, ${JSON.stringify(resolvedToken)}, ${optional})`;
    if (resolution.kind === "context") return "ctx";
    if (resolution.kind === "provider") {
      const { module, provider } = resolution.target;
      const resolvedToken = provider.token;
      if (module === this.module && provider.scope === scope) {
        if (provider.kind === "existing" && !provider.multi) {
          return this.depExpr(provider.useExisting ?? resolvedToken, kind, this.depOptions(provider, provider.useExisting ?? resolvedToken));
        }
        return this.locals[kind].get(resolvedToken) ?? camelName(resolvedToken);
      }
      return module === this.module
        ? read("services", resolvedToken)
        : read(`imported[${JSON.stringify(module.name)}]`, resolvedToken);
    }
    if (resolution.kind === "external") return read(kind === "services" ? "deps" : "platformDependencies.get(services)");
    // Invalid graphs are blocked by compileProject. Direct render callers still fail closed.
    return options.optional && resolution.kind === "missing" ? "null" : read("undefined", token, false);

  }
}

/** Stable topological sort of providers within a factory: providers depending on peers in the same factory are placed after them. */
export function orderProviders(providers: ProviderNode[]): ProviderNode[] {
  const groups = new Map<string, ProviderNode[]>();
  for (const provider of providers) groups.set(provider.token, [...(groups.get(provider.token) ?? []), provider]);
  const result: ProviderNode[] = [];
  while (groups.size > 0) {
    const next = [...groups].find(([, items]) => items.every(provider => provider.deps.every((dep, index) =>
      dependencyFlags(provider, dep, index).skipSelf || !groups.has(dep))));
    if (!next) { result.push(...[...groups.values()].flat()); break; }
    result.push(...next[1]); groups.delete(next[0]);
  }
  return result;
}

/**
 * Generates typed API client in client.ts from discovered Controllers and Routes.
 * Modeled after Angular HttpClient and typed contract clients.
 */

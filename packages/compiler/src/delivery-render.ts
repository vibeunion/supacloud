import { ExecutionManifestValidationError, validateExecutionManifest } from "./execution-manifest";
import type { ApplicationGraph } from "./types";
import type { DeliveryTarget } from "./delivery-schema";
import { renderApplication, type GenerateOptions } from "./generate";
import { joinRoutePaths } from "./util";
import { serializedExecutionSnapshot } from "./execution-snapshot";
import { createApplicationDevelopmentContext, parseApplicationDevelopmentContext } from "./application-development";
import { inspectAotCoverage } from "./route-schema-aot";

/** Keep conservative service factories while restricting exposed route/job descriptors. */
export function renderDeliveryTarget(
  graph: ApplicationGraph,
  target: DeliveryTarget,
  options: GenerateOptions,
) {
  const included = new Set(target.modules.map((module) => module.name));
  const includedUses = (graph.resourceUses ?? []).filter((use) => included.has(use.module)
    && (use.job === undefined || target.jobs.some(job => job.module === use.module && job.name === use.job)));
  const declaredResources = new Set(graph.modules.filter((module) => included.has(module.name))
    .flatMap((module) => module.resources ?? []));
  const resourceNames = new Set([...includedUses.map((use) => use.resource), ...declaredResources]);
  const projected: ApplicationGraph = {
    ...graph,
    modules: graph.modules.filter((module) => included.has(module.name)).map((module) => ({
      ...module,
      controllers: module.controllers.map((controller) => ({
        ...controller,
        routes: controller.routes.filter((route) => target.routes.some((owned) =>
          owned.module === module.name && owned.controller === controller.className
          && owned.handler === route.handler && owned.method === route.method
          && owned.path === joinRoutePaths(controller.path, route.path))),
      })),
      jobs: (module.jobs ?? []).filter((job) => target.jobs.some((owned) =>
        owned.module === module.name && owned.name === job.name && owned.className === job.className)),
    })),
    externalTokens: target.externalTokens,
    resourceUses: includedUses,
    resources: (graph.resources ?? []).filter((resource) => resourceNames.has(resource.name)),
  };
  // A successful writer must produce a document accepted by the same reader schema.
  const development = parseApplicationDevelopmentContext(createApplicationDevelopmentContext(projected, { byteBudget: "archive" }));
  // Existing root-provider pruning does not treat Jobs as roots; preserve all providers here.
  const rendered = renderApplication(projected, { ...options, treeShakeUnusedProviders: false });
  const executionDiagnostics = validateExecutionManifest(rendered.executionPlan, options.commandCapabilities);
  if (executionDiagnostics.some((diagnostic) => diagnostic.severity === "error")) {
    throw new ExecutionManifestValidationError(executionDiagnostics);
  }
  const aotCoverage = inspectAotCoverage(projected);
  const aotFallbackCount =
    aotCoverage.routes.reduce((sum, route) => sum + route.fallbacks.length, 0)
    + aotCoverage.jobs.reduce((sum, job) => sum + job.fallbacks.length, 0);
  return {
    ...rendered,
    aotFallbackCount,
    executionSnapshot: serializedExecutionSnapshot(projected),
    applicationDevelopment: JSON.stringify(development, null, 2) + "\n",
  };
}

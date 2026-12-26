import { Type, type Static } from "typebox";
import { createPrecompiledTypeBoxCheck } from "./compiled-check";
import {
  DeliveryFunctionRuntimeCompatSchema,
  parseDeliveryFunctionRuntimeCompat,
  type DeliveryFunctionRuntimeCompat,
} from "./runtime-compat";
import { WorkerExecutionSchema, WorkerExecutionGroupSchema, ComputeResourcesSchema, validateWorkerExecution } from "./worker-execution";

const objectOptions = { additionalProperties: false } as const;
const reference = Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z][A-Za-z0-9_.:/-]*$" });
const references = Type.Array(reference, { uniqueItems: true });
const kind = Type.Union([Type.Literal("api"), Type.Literal("jobs"), Type.Literal("webhook"), Type.Literal("function")]);
const isolation = Type.Union([Type.Literal("shared"), Type.Literal("process")]);
const targetName = Type.String({ pattern: "^[a-z][a-z0-9-]{0,62}$" });
const functionSlug = Type.String({ pattern: "^[a-z][a-z0-9-]{0,62}$" });
const mode = Type.Union([Type.Literal("required"), Type.Literal("none")]);
const functionDatabaseSecret = Type.String({ maxLength: 64, pattern: "^APP_[A-Z][A-Z0-9_]*_DATABASE_URL$" });
export const DeliveryFilePathSchema = Type.String({
  maxLength: 512,
  pattern: "^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$",
});
/** Declarative Edge Function target; module-backed targets project HTTP routes into the Function. */
const functionTarget = Type.Object({
  slug: functionSlug,
  entrypoint: DeliveryFilePathSchema,
  verifyJwt: Type.Boolean(),
  databaseSecret: Type.Optional(functionDatabaseSecret),
  runtimeCompat: Type.Optional(DeliveryFunctionRuntimeCompatSchema),
}, objectOptions);

/** Convenience declaration expanded into a module-owned Function target. */
const automaticFunction = Type.Object({
  name: Type.Optional(targetName),
  slug: functionSlug,
  modules: Type.Array(reference, { minItems: 1, uniqueItems: true }),
  entrypoint: DeliveryFilePathSchema,
  verifyJwt: Type.Boolean(),
  databaseSecret: Type.Optional(functionDatabaseSecret),
  runtimeCompat: Type.Optional(DeliveryFunctionRuntimeCompatSchema),
}, objectOptions);

export const DeliveryOptionsSchema = Type.Object({
  version: Type.Literal(1),
  httpProfile: Type.Optional(Type.Union([
    Type.Literal("function-data-plane"),
    Type.Literal("model-command"),
  ])),
  runtimeCompat: Type.Optional(DeliveryFunctionRuntimeCompatSchema),
  execution: Type.Optional(WorkerExecutionSchema),
  targets: Type.Optional(Type.Array(Type.Object({
    name: targetName,
    kind,
    modules: Type.Optional(Type.Array(reference, { minItems: 1, uniqueItems: true })),
    isolation: Type.Optional(isolation),
    capabilities: Type.Optional(references),
    compute: Type.Optional(ComputeResourcesSchema),
    function: Type.Optional(functionTarget),
  }, objectOptions))),
  functions: Type.Optional(Type.Array(automaticFunction, { maxItems: 32 })),
  // These are declarations, never evidence that a remote host enforces isolation.
  runtime: Type.Optional(Type.Object({
    processIsolation: Type.Boolean(),
    durableQueue: Type.Boolean(),
    capabilities: references,
  }, objectOptions)),
  build: Type.Optional(Type.Object({
    minify: Type.Optional(Type.Boolean()),
    /**
     * Explicit legacy escape hatch allowing runtime `eval` / `new Function` / `ElysiaAdapter`
     * in delivery bundles. Disabled (`false`) by default; when enabled, emits an explicit
     * `bundle/legacy-eval-opt-out.json` marker inside the target artifact inventory.
     *
     * @deprecated Deprecated escape hatch (SC9006, auto-retires in @supacloud/compiler 0.94.0). Remove `legacyAllowRuntimeEval` and eliminate runtime `eval` / `new Function` / `ElysiaAdapter` emissions.
     */
    legacyAllowRuntimeEval: Type.Optional(Type.Boolean()),
    environmentContract: Type.Optional(reference),
    migrations: Type.Optional(Type.Array(Type.Object({
      source: DeliveryFilePathSchema,
      version: Type.String({ pattern: "^[1-9][0-9]{0,18}$" }),
      name: Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_-]{0,127}$" }),
      executor: Type.Union([Type.Literal("project-migration"), Type.Literal("operator-provisioning")]),
    }, objectOptions), { maxItems: 128 })),
    httpApplications: Type.Optional(Type.Array(Type.Object({
      target: Type.String({ pattern: "^[a-z][a-z0-9-]{0,62}$" }),
      source: DeliveryFilePathSchema,
      /** Let the generated delivery wrapper create and inject DB_CLIENT. */
      database: Type.Optional(Type.Boolean()),
    }, objectOptions))),
    workerApplications: Type.Optional(Type.Array(Type.Object({
      target: Type.String({ pattern: "^[a-z][a-z0-9-]{0,62}$" }),
      source: DeliveryFilePathSchema,
      /** Let the generated delivery wrapper create and inject DB_CLIENT. */
      database: Type.Optional(Type.Boolean()),
    }, objectOptions))),
    assets: Type.Optional(Type.Array(Type.Object({
      target: Type.String({ pattern: "^[a-z][a-z0-9-]{0,62}$" }),
      source: DeliveryFilePathSchema,
      path: DeliveryFilePathSchema,
    }, objectOptions))),
    /** Optional portable Stage-1 PGO order profiles copied into bundle/pgo.*.order for Stage-2 derivation. */
    pgoOrders: Type.Optional(Type.Array(Type.Object({
      target: Type.String({ pattern: "^[a-z][a-z0-9-]{0,62}$" }),
      aotOrderSource: Type.Optional(DeliveryFilePathSchema),
      bytecodeOrderSource: Type.Optional(DeliveryFilePathSchema),
    }, objectOptions))),
  }, objectOptions)),
}, objectOptions);

export type DeliveryOptions = Static<typeof DeliveryOptionsSchema>;

export const DeliveryDiagnosticSchema = Type.Object({
  severity: Type.Union([Type.Literal("error"), Type.Literal("warn")]),
  code: Type.String(),
  message: Type.String(),
  suggestion: Type.Optional(Type.String()),
  file: Type.Optional(Type.String()),
  line: Type.Optional(Type.Integer({ minimum: 1 })),
}, objectOptions);

const routeSchema = Type.Object({
  module: Type.String(),
  controller: Type.String(),
  handler: Type.String(),
  method: Type.Union([
    Type.Literal("GET"), Type.Literal("POST"), Type.Literal("PUT"), Type.Literal("PATCH"),
    Type.Literal("DELETE"), Type.Literal("HEAD"), Type.Literal("OPTIONS"),
  ]),
  path: Type.String(),
  command: Type.Optional(Type.String()),
  idempotency: Type.Optional(mode),
  reason: Type.Union([Type.Literal("default-http"), Type.Literal("explicit-module")]),
}, objectOptions);

const jobSchema = Type.Object({
  module: Type.String(),
  name: Type.String(),
  className: Type.String(),
  serviceKey: Type.String(),
  reason: Type.Union([Type.Literal("declared-job"), Type.Literal("explicit-module")]),
}, objectOptions);

export const DeliveryTargetSchema = Type.Object({
  name: Type.String(),
  kind,
  isolation,
  execution: Type.Optional(WorkerExecutionGroupSchema),
  compute: Type.Optional(ComputeResourcesSchema),
  roots: Type.Array(Type.String()),
  modules: Type.Array(Type.Object({
    name: Type.String(),
    reason: Type.Union([Type.Literal("owner"), Type.Literal("dependency")]),
    importedBy: Type.Array(Type.String()),
  }, objectOptions)),
  routes: Type.Array(routeSchema),
  jobs: Type.Array(jobSchema),
  externalTokens: Type.Array(Type.String()),
  function: Type.Optional(functionTarget),
  requirements: Type.Object({
    processIsolation: Type.Boolean(),
    durableQueue: Type.Boolean(),
    capabilities: references,
  }, objectOptions),
  runtimeStatus: Type.Union([Type.Literal("unchecked"), Type.Literal("declared-compatible")]),
}, objectOptions);

export const DeliveryPlanSchema = Type.Object({
  schemaVersion: Type.Literal(1),
  policyVersion: Type.Literal("module-workload-v1"),
  digestScope: Type.Literal("topology-only"),
  topologyDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
  deploymentReady: Type.Literal(false),
  targets: Type.Array(DeliveryTargetSchema),
}, objectOptions);

export const DeliveryPlanResultSchema = Type.Union([
  Type.Object({
    ok: Type.Literal(true),
    plan: DeliveryPlanSchema,
    diagnostics: Type.Array(DeliveryDiagnosticSchema),
    written: Type.Array(Type.String(), { maxItems: 0 }),
  }, objectOptions),
  Type.Object({
    ok: Type.Literal(false),
    plan: Type.Null(),
    diagnostics: Type.Array(DeliveryDiagnosticSchema),
    written: Type.Array(Type.String(), { maxItems: 0 }),
  }, objectOptions),
]);

export type DeliveryTarget = Static<typeof DeliveryTargetSchema>;
export type DeliveryPlan = Static<typeof DeliveryPlanSchema>;
export type DeliveryDiagnostic = Static<typeof DeliveryDiagnosticSchema>;
export type DeliveryPlanResult = Static<typeof DeliveryPlanResultSchema>;

export class DeliveryConfigurationError extends Error {
  readonly code = "delivery-config-invalid";

  constructor() {
    // Never include rejected values: configuration may accidentally contain secrets.
    super("Invalid delivery configuration. Expected version: 1 and supported delivery options (including httpProfile, targets, runtime and build); unknown keys and invalid references are rejected.");
    this.name = "DeliveryConfigurationError";
  }
}

function normalizeOptionalDeliveryCompat(
  compat: DeliveryFunctionRuntimeCompat | undefined,
): DeliveryFunctionRuntimeCompat | undefined {
  if (compat === undefined) return undefined;
  try {
    return parseDeliveryFunctionRuntimeCompat(compat);
  } catch {
    throw new DeliveryConfigurationError();
  }
}

const checkDeliveryOptions = createPrecompiledTypeBoxCheck(DeliveryOptionsSchema);
const checkDeliveryPlanResult = createPrecompiledTypeBoxCheck(DeliveryPlanResultSchema);

export function parseDeliveryOptions(value: unknown): DeliveryOptions {
  if (value === undefined) return { version: 1 };
  if (!checkDeliveryOptions(value)) throw new DeliveryConfigurationError();
  const defaultRuntimeCompat = normalizeOptionalDeliveryCompat(value.runtimeCompat);
  if (value.targets?.some(target => target.compute && target.isolation === "shared")) {
    throw new DeliveryConfigurationError();
  }
  for (const target of value.targets ?? []) {
    // Function targets always carry an entrypoint descriptor. They may also own
    // modules whose HTTP routes are projected into that Function.
    const invalidShape = target.kind === "function"
      ? target.function === undefined || target.compute !== undefined
        || (target.function.databaseSecret !== undefined && target.modules === undefined)
      : target.modules === undefined || target.function !== undefined;
    if (invalidShape) throw new DeliveryConfigurationError();
    normalizeOptionalDeliveryCompat(target.function?.runtimeCompat);
  }
  const targetNames = new Set((value.targets ?? []).map(target => target.name));
  const functionSlugs = new Set<string>();
  for (const target of value.targets ?? []) {
    if (target.function !== undefined && functionSlugs.has(target.function.slug)) {
      throw new DeliveryConfigurationError();
    }
    if (target.function !== undefined) functionSlugs.add(target.function.slug);
  }
  for (const declared of value.functions ?? []) {
    normalizeOptionalDeliveryCompat(declared.runtimeCompat);
    const name = declared.name ?? declared.slug;
    if (targetNames.has(name) || functionSlugs.has(declared.slug)) {
      throw new DeliveryConfigurationError();
    }
    targetNames.add(name);
    functionSlugs.add(declared.slug);
  }
  const migrations = value.build?.migrations ?? [];
  try { validateWorkerExecution(value.execution?.groups ?? []); }
  catch { throw new DeliveryConfigurationError(); }
  if (new Set(migrations.map(item => item.version)).size !== migrations.length
    || new Set(migrations.map(item => item.source)).size !== migrations.length
    || migrations.some(item => BigInt(item.version) > 9_223_372_036_854_775_807n
      || !/\.sql$/i.test(item.source) || item.source.split("/").includes("node_modules"))) {
    throw new DeliveryConfigurationError();
  }
  const pgoOrders = value.build?.pgoOrders ?? [];
  if (new Set(pgoOrders.map(item => item.target)).size !== pgoOrders.length
    || pgoOrders.some(item => item.aotOrderSource === undefined && item.bytecodeOrderSource === undefined)) {
    throw new DeliveryConfigurationError();
  }
  const normalizedTargets = value.targets?.map((target) => {
    if (target.kind !== "function" || target.function === undefined) return target;
    const effectiveCompat = normalizeOptionalDeliveryCompat(target.function.runtimeCompat) ?? defaultRuntimeCompat;
    if (effectiveCompat === undefined) return target;
    return {
      ...target,
      function: {
        ...target.function,
        runtimeCompat: effectiveCompat,
      },
    };
  });
  const normalizedBase: DeliveryOptions = {
    ...value,
    ...(defaultRuntimeCompat === undefined ? {} : { runtimeCompat: defaultRuntimeCompat }),
    ...(normalizedTargets === undefined ? {} : { targets: normalizedTargets }),
  };
  if (normalizedBase.functions === undefined || normalizedBase.functions.length === 0) return normalizedBase;
  const targets = [...(normalizedBase.targets ?? [])];
  for (const declared of normalizedBase.functions) {
    const effectiveCompat = normalizeOptionalDeliveryCompat(declared.runtimeCompat) ?? defaultRuntimeCompat;
    targets.push({
      name: declared.name ?? declared.slug,
      kind: "function",
      modules: [...declared.modules],
      function: {
        slug: declared.slug,
        entrypoint: declared.entrypoint,
        verifyJwt: declared.verifyJwt,
        ...(declared.databaseSecret === undefined ? {} : { databaseSecret: declared.databaseSecret }),
        ...(effectiveCompat === undefined ? {} : { runtimeCompat: effectiveCompat }),
      },
    });
  }
  const { functions: _expandedFunctions, ...rest } = normalizedBase;
  return { ...rest, targets };
}

/** Validate plans received from files/messages before using their typed contract. */
export function parseDeliveryPlanResult(value: unknown): DeliveryPlanResult {
  if (!checkDeliveryPlanResult(value)) throw new Error("Invalid delivery plan result.");
  return value;
}

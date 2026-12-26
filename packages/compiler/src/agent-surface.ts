import {
  collectEffectiveContractSpecs,
  resolveRouteContractProjection,
  type ContractValidatorSpec,
} from "./contract-codegen";
import type { DataCatalogDocument } from "./data-catalog";
import { featureTransitionForRoute } from "./feature";
import type { ApplicationGraph, CommandNode, ControllerNode, ModuleNode, RouteNode } from "./types";
import { joinRoutePaths } from "./util";

export type AgentActionSideEffect = "read" | "write" | "destructive";

export interface AgentOperationSemantics {
  readonly sideEffect: AgentActionSideEffect;
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly requiresConfirmation: boolean;
  readonly permission: string | null;
}

export interface ClassifyAgentOperationInput {
  readonly method: string;
  readonly path: string;
  readonly handler?: string;
  readonly commandName?: string;
  readonly permission?: string;
  readonly idempotency?: "required" | "none";
}

export interface ModelContextPropertySchema {
  readonly type: string;
  readonly description?: string;
  readonly enum?: readonly string[];
  readonly required?: boolean;
  readonly format?: string;
  readonly pattern?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly properties?: Readonly<Record<string, Record<string, unknown>>>;
  readonly requiredProperties?: readonly string[];
}

export interface ModelContextInputSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, ModelContextPropertySchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties: false;
}

export interface ModelContextToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly method: string;
  readonly path: string;
  readonly module: string;
  readonly command: string | null;
  readonly inputSchema: ModelContextInputSchema;
  readonly annotations: AgentOperationSemantics;
}

export interface ModelContextResourceDescriptor {
  readonly name: string;
  readonly table: string;
  readonly schema: string;
  readonly filterableFields: readonly string[];
  readonly operations: readonly ("read" | "create" | "update" | "delete")[];
}

export interface ModelContextManifest {
  readonly schemaVersion: "2026-11";
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly llmsTxtPath: string;
  readonly openapiPath?: string;
  readonly tools: readonly ModelContextToolDescriptor[];
  readonly resources: readonly ModelContextResourceDescriptor[];
}

export interface AgentSurfaceOptions {
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly llmsTxtPath?: string;
  readonly openapiPath?: string;
  readonly catalog?: DataCatalogDocument;
  /** Optional compile-time contract validator specifications projected onto tool inputSchema definitions. */
  readonly contracts?: readonly ContractValidatorSpec[];
  /** Optional granted permissions whitelist used to prune unauthorized operations at runtime. */
  readonly allowedPermissions?: readonly string[];
  /** Host-provided browser runtime tool names advertised in llms.txt; defaults to the svadmin/WebMCP surface. */
  readonly browserRuntimeTools?: readonly string[];
}

const DEFAULT_BROWSER_RUNTIME_TOOLS: readonly string[] = [
  "`document.modelContext` (WebMCP)",
  "`window.__SVADMIN_AGENT__`",
];

const DESTRUCTIVE_ACTION_PATTERN = /(?:^|[_./:-])(delete|remove|destroy|purge|revoke|drop|approve|reject|sign|publish|archive)(?:$|[_./:-]|[A-Z])/i;

function isPermissionAllowed(
  requiredPermission: string | undefined,
  allowedPermissions: readonly string[] | undefined,
): boolean {
  if (!requiredPermission || allowedPermissions === undefined) return true;
  for (const granted of allowedPermissions) {
    if (granted === "*" || granted === requiredPermission) return true;
    if (granted.endsWith(":*") || granted.endsWith(".*")) {
      const prefix = granted.slice(0, -2);
      if (requiredPermission.startsWith(`${prefix}:`) || requiredPermission.startsWith(`${prefix}.`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Derives deterministic agent execution and confirmation semantics from HTTP method,
 * route/command identifiers, idempotency contract, and permission boundary.
 */
export function classifyAgentOperationSemantics(
  input: ClassifyAgentOperationInput,
): AgentOperationSemantics {
  const upperMethod = input.method.toUpperCase();
  const permission = input.permission ?? null;
  const isReadHttp = upperMethod === "GET" || upperMethod === "HEAD" || upperMethod === "OPTIONS";

  if (isReadHttp && !input.commandName) {
    return {
      sideEffect: "read",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      requiresConfirmation: false,
      permission,
    };
  }

  const combinedTokens = [input.path, input.handler ?? "", input.commandName ?? ""].join(" ");
  const isDestructive = upperMethod === "DELETE" || DESTRUCTIVE_ACTION_PATTERN.test(combinedTokens);
  const idempotentHint = upperMethod === "DELETE"
    || upperMethod === "PUT"
    || input.idempotency === "required";

  if (isDestructive) {
    return {
      sideEffect: "destructive",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint,
      requiresConfirmation: true,
      permission,
    };
  }

  return {
    sideEffect: "write",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint,
    requiresConfirmation: Boolean(input.commandName || permission),
    permission,
  };
}

function sanitizeToolIdentifier(parts: readonly string[]): string {
  return parts
    .join("_")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

interface ResolvedRouteSurface {
  readonly module: ModuleNode;
  readonly controller: ControllerNode;
  readonly route: RouteNode;
  readonly fullPath: string;
  readonly command: CommandNode | undefined;
  readonly commandRef: string | undefined;
  readonly permission: string | undefined;
  readonly idempotency: "required" | "none";
  readonly semantics: AgentOperationSemantics;
}

function collectResolvedRoutes(
  graph: ApplicationGraph,
  allowedPermissions?: readonly string[],
): readonly ResolvedRouteSurface[] {
  const commandByKey = new Map<string, CommandNode>();
  for (const mod of graph.modules) {
    for (const cmd of mod.commands) {
      commandByKey.set(`${mod.name}:${cmd.className}`, cmd);
      commandByKey.set(`${mod.name}:${cmd.name}`, cmd);
      commandByKey.set(cmd.className, cmd);
      commandByKey.set(cmd.name, cmd);
    }
  }

  const items: ResolvedRouteSurface[] = [];
  for (const mod of graph.modules) {
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const openapiData = route.data?.["openapi"];
        if (openapiData !== null && typeof openapiData === "object" && "hide" in openapiData && openapiData.hide === true) {
          continue;
        }
        const fullPath = joinRoutePaths(ctrl.path, route.path);
        const transition = featureTransitionForRoute(mod, ctrl, route);
        const commandRef = route.command ?? transition?.command;
        const command = commandRef
          ? (commandByKey.get(`${mod.name}:${commandRef}`) ?? commandByKey.get(commandRef))
          : undefined;
        const permission = route.permission ?? command?.permission ?? transition?.permission;
        if (!isPermissionAllowed(permission, allowedPermissions)) {
          continue;
        }
        const idempotency = route.idempotency ?? command?.idempotency ?? transition?.idempotency ?? "none";
        const resolvedCommandName = command?.name ?? commandRef;
        const semantics = classifyAgentOperationSemantics({
          method: route.method,
          path: fullPath,
          handler: route.handler,
          ...(resolvedCommandName !== undefined ? { commandName: resolvedCommandName } : {}),
          ...(permission !== undefined ? { permission } : {}),
          idempotency,
        });
        items.push({
          module: mod,
          controller: ctrl,
          route,
          fullPath,
          command,
          commandRef,
          permission,
          idempotency,
          semantics,
        });
      }
    }
  }

  items.sort((a, b) =>
    a.fullPath.localeCompare(b.fullPath)
    || a.route.method.localeCompare(b.route.method)
    || a.controller.className.localeCompare(b.controller.className)
    || a.route.handler.localeCompare(b.route.handler));
  return items;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isUnknownList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function applyOverlayToModelContextProperty(
  base: ModelContextPropertySchema,
  overlay: Readonly<Record<string, unknown>> | undefined,
): ModelContextPropertySchema {
  if (!overlay) return base;
  const overlayEnum = isUnknownList(overlay["enum"])
    ? overlay["enum"].map((v: unknown) => String(v))
    : undefined;
  const inferredType = overlay["type"] === "integer"
    ? "integer"
    : (overlay["minimum"] !== undefined
      || overlay["maximum"] !== undefined
      || overlay["exclusiveMinimum"] !== undefined
      || overlay["exclusiveMaximum"] !== undefined)
      ? "number"
      : base.type;
  return {
    ...base,
    type: inferredType,
    ...(overlayEnum && overlayEnum.length > 0 ? { enum: overlayEnum } : {}),
    ...(typeof overlay["format"] === "string" ? { format: overlay["format"] } : {}),
    ...(typeof overlay["pattern"] === "string" ? { pattern: overlay["pattern"] } : {}),
    ...(typeof overlay["minimum"] === "number" ? { minimum: overlay["minimum"] } : {}),
    ...(typeof overlay["maximum"] === "number" ? { maximum: overlay["maximum"] } : {}),
    ...(typeof overlay["exclusiveMinimum"] === "number" ? { exclusiveMinimum: overlay["exclusiveMinimum"] } : {}),
    ...(typeof overlay["exclusiveMaximum"] === "number" ? { exclusiveMaximum: overlay["exclusiveMaximum"] } : {}),
    ...(typeof overlay["minLength"] === "number" ? { minLength: overlay["minLength"] } : {}),
    ...(typeof overlay["maxLength"] === "number" ? { maxLength: overlay["maxLength"] } : {}),
  };
}

function buildRouteToolSchema(
  item: ResolvedRouteSurface,
  effectiveContractSpecs: readonly ContractValidatorSpec[],
): ModelContextInputSchema {
  const properties: Record<string, ModelContextPropertySchema> = {};
  const required: string[] = [];

  const pathParams = new Set<string>([
    ...(item.fullPath.match(/:([A-Za-z0-9_]+)/g) ?? []).map((token) => token.slice(1)),
    ...(item.fullPath.endsWith("/*") ? ["*"] : []),
    ...(item.route.pathParams ?? []),
  ]);
  const queryParams = new Set<string>([
    ...(item.route.queryBindings ?? []),
    ...(item.route.handlerParams ?? [])
      .filter((hp): hp is typeof hp & { bindingName: string } => hp.kind === "query" && hp.bindingName !== undefined)
      .map((hp) => hp.bindingName),
  ]);

  const contractProjection = effectiveContractSpecs.length > 0
    ? resolveRouteContractProjection({
        module: item.module,
        controller: item.controller,
        route: item.route,
        effectiveSpecs: effectiveContractSpecs,
        ...(item.command
          ? { boundCommandName: item.command.name, boundCommandClassName: item.command.className }
          : {}),
        pathParamNames: [...pathParams],
        queryParamNames: [...queryParams],
        hasBody: item.route.body !== undefined,
      })
    : undefined;

  for (const param of [...pathParams].sort()) {
    if (!param) continue;
    properties[param] = applyOverlayToModelContextProperty(
      {
        type: "string",
        description: `URL path parameter '${param}'`,
      },
      contractProjection?.paramConstraints[param],
    );
    required.push(param);
  }

  if (contractProjection) {
    for (const qKey of Object.keys(contractProjection.queryConstraints)) queryParams.add(qKey);
    for (const qReq of contractProjection.queryRequired) queryParams.add(qReq);
  }
  for (const queryName of [...queryParams].sort()) {
    if (!queryName || properties[queryName] !== undefined) continue;
    properties[queryName] = applyOverlayToModelContextProperty(
      {
        type: "string",
        description: `URL query parameter '${queryName}'`,
      },
      contractProjection?.queryConstraints[queryName],
    );
    if (contractProjection?.queryRequired.has(queryName) && !required.includes(queryName)) {
      required.push(queryName);
    }
  }

  if (item.route.body !== undefined) {
    const bodyOverlay = contractProjection?.bodyOverlaySchema;
    const rawOverlayProps = bodyOverlay && isPlainObject(bodyOverlay["properties"])
      ? bodyOverlay["properties"]
      : undefined;
    const cleanOverlayProps: Record<string, Record<string, unknown>> = {};
    if (rawOverlayProps) {
      for (const [k, v] of Object.entries(rawOverlayProps)) {
        if (isPlainObject(v)) cleanOverlayProps[k] = v;
      }
    }
    const overlayRequired = bodyOverlay && isUnknownList(bodyOverlay["required"])
      ? bodyOverlay["required"].filter((r: unknown): r is string => typeof r === "string")
      : [];
    properties["body"] = {
      type: "object",
      description: `JSON request payload conforming to schema '${item.route.body}'`,
      ...(Object.keys(cleanOverlayProps).length > 0 ? { properties: cleanOverlayProps } : {}),
      ...(overlayRequired.length > 0 ? { requiredProperties: overlayRequired } : {}),
    };
    required.push("body");
  }

  if (item.idempotency === "required") {
    properties["idempotencyKey"] = {
      type: "string",
      description: "Client-generated idempotency key sent in the Idempotency-Key header",
    };
    required.push("idempotencyKey");
  }

  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

function extractCatalogResources(catalog: DataCatalogDocument | undefined): readonly ModelContextResourceDescriptor[] {
  if (!catalog) return [];
  const resources: ModelContextResourceDescriptor[] = [];
  for (const model of catalog.models) {
    if (model.ignored) continue;
    const filterableFields = model.fields
      .filter((field) => !field.ignored && (field.kind === "scalar" || field.kind === "enum") && field.typeName !== "Json")
      .map((field) => field.name);
    resources.push({
      name: model.name,
      table: model.table,
      schema: model.schema,
      filterableFields,
      operations: ["read", "create", "update", "delete"],
    });
  }
  resources.sort((a, b) => a.table.localeCompare(b.table));
  return resources;
}

/**
 * Generates a machine-readable `/.well-known/model-context.json` discovery manifest
 * from the compiled `ApplicationGraph` and optional `DataCatalogDocument`.
 */
export function buildCompilerModelContextManifest(
  graph: ApplicationGraph,
  options: AgentSurfaceOptions = {},
): ModelContextManifest {
  const name = options.name ?? "SupaCloud Application";
  const version = options.version ?? "1.0.0";
  const description = options.description ?? `${name} agent-ready capability and route manifest`;
  const llmsTxtPath = options.llmsTxtPath ?? "/llms.txt";
  const resolvedRoutes = collectResolvedRoutes(graph, options.allowedPermissions);
  const effectiveContractSpecs = collectEffectiveContractSpecs(graph, options.contracts);
  const usedToolNames = new Set<string>();

  const tools: ModelContextToolDescriptor[] = resolvedRoutes.map((item) => {
    const controllerBase = item.controller.className.replace(/Controller$/, "") || item.module.name;
    const baseName = sanitizeToolIdentifier([item.module.name, controllerBase, item.route.handler]);
    let toolName = baseName || "operation";
    let suffix = 2;
    while (usedToolNames.has(toolName)) {
      toolName = `${baseName}_${suffix}`;
      suffix += 1;
    }
    usedToolNames.add(toolName);

    const summary = item.route.title ?? `${item.route.method} ${item.fullPath}`;
    return {
      name: toolName,
      description: summary,
      method: item.route.method,
      path: item.fullPath,
      module: item.module.name,
      command: item.command?.name ?? item.commandRef ?? null,
      inputSchema: buildRouteToolSchema(item, effectiveContractSpecs),
      annotations: item.semantics,
    };
  });

  return {
    schemaVersion: "2026-11",
    name,
    version,
    description,
    llmsTxtPath,
    ...(options.openapiPath !== undefined ? { openapiPath: options.openapiPath } : {}),
    tools,
    resources: extractCatalogResources(options.catalog),
  };
}

/**
 * Renders a curated `/llms.txt` Markdown map (llmstxt.org v2 format) summarizing
 * data resources, URL filter conventions, governed endpoints, and agent safety rules.
 */
export function renderCompilerLlmsTxt(
  graph: ApplicationGraph,
  options: AgentSurfaceOptions = {},
): string {
  const manifest = buildCompilerModelContextManifest(graph, options);
  const browserRuntimeTools = options.browserRuntimeTools ?? DEFAULT_BROWSER_RUNTIME_TOOLS;
  const lines: string[] = [
    `# ${manifest.name}`,
    "",
    `> ${manifest.description}`,
    "",
    "## Machine-Readable Contracts",
    "- Static tool & resource manifest: `/.well-known/model-context.json`",
    ...(manifest.openapiPath ? [`- OpenAPI 3.1 specification: \`${manifest.openapiPath}\``] : []),
    ...(browserRuntimeTools.length > 0
      ? [`- Host-provided browser runtime tools: ${browserRuntimeTools.join(", ")}`]
      : []),
    "",
  ];

  if (manifest.resources.length > 0) {
    lines.push(
      "## Data Resources & URL Filter Parameters",
      "- Standard list query convention: `?page=1&pageSize=20&sort=<field>&order=asc|desc&q=<keyword>&<field>=<exactValue>`",
    );
    for (const res of manifest.resources) {
      const filters = res.filterableFields.length > 0 ? res.filterableFields.join(", ") : "none";
      lines.push(`- \`${res.table}\` (model \`${res.name}\`, schema \`${res.schema}\`): filterable fields = ${filters}`);
    }
    lines.push("");
  }

  lines.push("## Governed Operations");
  if (manifest.tools.length === 0) {
    lines.push("- No accessible operations.");
  } else {
    for (const tool of manifest.tools) {
      const safetyBadge = tool.annotations.readOnlyHint
        ? "[read-only]"
        : tool.annotations.destructiveHint
          ? "[destructive: confirm-required]"
          : tool.annotations.requiresConfirmation
            ? "[write: confirm-required]"
            : "[write]";
      const permNote = tool.annotations.permission ? ` perm=\`${tool.annotations.permission}\`` : "";
      const cmdNote = tool.command ? ` cmd=\`${tool.command}\`` : "";
      lines.push(`- \`${tool.method} ${tool.path}\` (${tool.name}) ${safetyBadge}${cmdNote}${permNote} — ${tool.description}`);
    }
  }
  lines.push(
    "",
    "## Agent Interaction Guidelines",
    "- Navigate directly via URL query parameters for filtering/sorting instead of simulating filter box clicks.",
    "- Separate form prefill (`fill_form`) from mutation commit (`submit_form`).",
    "- Never auto-execute operations marked `confirm-required` without explicit user approval.",
    "",
    "## Backend AOT & Monomorphic Codegen Rules",
    "- Author backend code as Pure ESM + Strict TypeScript (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`); avoid `require()`, `module.exports`, and `exports.*` (`SC4253`).",
    "- Prefer built-in / Pure-ESM AOT APIs: `Bun.password` over `bcrypt`/`bcryptjs`/`argon2`, `jose` over `jsonwebtoken`, `crypto.randomUUID()` / `Bun.randomUUIDv7()` over `uuid`/`cuid`, native `fetch` over `axios`/`got`/`node-fetch`, static `TypeBox` schemas over `ajv`/`joi`/`yup`, native `console.warn` / `@Deprecated` over `depd`, and `READ_CACHE_STORE_PORT` / `@Job` (PGMQ) over `ioredis`/`bullmq` (`SC4108` / `SC4253`).",
    "- Under `publishAot: true` (`native-aot` / `strict`), keep third-party dependencies AOT-compatible (`SC4108`) and isolate unavoidable legacy adapters behind DI Ports (`allowModules`). For gradual migration, use Hybrid `publishAot: \"compatible\"` (`aotProfile: \"aot-compatible\"`) to run `--compile --aot --disallow-code-generation-from-strings=strict` while blocking hard eval/native-addon blockers as errors and warning on soft JS slow-paths, then inspect hot paths via `supacloud-compiler explain-aot`.",
    "- Keep object shapes monomorphic for JSC Hidden Classes / Structure IDs (`SC4254`): emit object literal properties in a consistent canonical order across return branches and avoid `delete obj.prop` (initialize optional fields to `undefined` or use `compileCanonicalObjectMaterializer`).",
    "",
  );

  return lines.join("\n");
}

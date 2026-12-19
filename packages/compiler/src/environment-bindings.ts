import { Type } from "typebox";
import { createPrecompiledTypeBoxCheck } from "./typebox-aot";
import type { ApplicationGraph, InfraResourceKind } from "./types";

/** Static binding references only; this never proves runtime availability or permissions. */
export const ENVIRONMENT_BINDINGS_SCHEMA = "supacloud.environments.v1";
export const ENVIRONMENT_BINDINGS_PROJECTION_SCHEMA = "supacloud.environment-bindings.v1";
export const ENVIRONMENT_BINDING_REFERENCE_PATTERN = "^(?:local|[a-z][a-z0-9-]{0,15}:[A-Za-z0-9][A-Za-z0-9_.-]{0,63})$";

export const ENVIRONMENT_BINDINGS_LIMITS: {
  readonly environments: number;
  readonly bindings: number;
  readonly resources: number;
  readonly outputBytes: number;
} = Object.freeze({ environments: 32, bindings: 128, resources: 64, outputBytes: 65_536 });

export type EnvironmentBindingErrorCode =
  | "ENVIRONMENT_BINDINGS_INVALID"
  | "ENVIRONMENT_BINDINGS_TOO_LARGE"
  | "ENVIRONMENT_BINDINGS_UNKNOWN_ENVIRONMENT"
  | "ENVIRONMENT_BINDINGS_PRODUCTION_FORBIDDEN";

export class EnvironmentBindingError extends Error {
  constructor(readonly code: EnvironmentBindingErrorCode) {
    super(code);
    this.name = "EnvironmentBindingError";
  }
}

export type EnvironmentBindingDiagnosticCode =
  | "missing-environment-binding"
  | "unknown-environment-binding"
  | "invalid-environment-binding";

export interface EnvironmentBindingDiagnostic {
  code: EnvironmentBindingDiagnosticCode;
  severity: "error";
  environment: string;
  resource?: string;
  message: string;
}

export interface EnvironmentBindingsDocument {
  schema: typeof ENVIRONMENT_BINDINGS_SCHEMA;
  environments: Record<string, { bindings: Record<string, string> }>;
}

export interface EnvironmentBindingEntry {
  resource: string;
  kind: InfraResourceKind;
  binding: string;
}

export interface EnvironmentBindingsProjection {
  schema: typeof ENVIRONMENT_BINDINGS_PROJECTION_SCHEMA;
  environment: string;
  bindings: EnvironmentBindingEntry[];
  omitted: { resources: number };
  limits: typeof ENVIRONMENT_BINDINGS_LIMITS;
}

export interface EnvironmentBindingsResult {
  projection: EnvironmentBindingsProjection;
  diagnostics: EnvironmentBindingDiagnostic[];
}

const environmentName = Type.String({ minLength: 1, maxLength: 32, pattern: "^[a-z][a-z0-9-]{0,31}$" });
const resourceName = Type.String({ minLength: 1, maxLength: 512, pattern: "^[^\\u0000-\\u001f\\u007f]+$" });
const reference = Type.String({ minLength: 1, maxLength: 128 });
const documentSchema = Type.Object({
  schema: Type.Literal(ENVIRONMENT_BINDINGS_SCHEMA),
  environments: Type.Record(
    environmentName,
    Type.Object({ bindings: Type.Record(resourceName, reference) }, { additionalProperties: false }),
  ),
}, { additionalProperties: false });
const checkEnvironmentBindingsDocument = createPrecompiledTypeBoxCheck(documentSchema);
const referencePattern = new RegExp(ENVIRONMENT_BINDING_REFERENCE_PATTERN);

function sortedKeys(value: Record<string, unknown>): string[] {
  return Object.keys(value).sort((a, b) => a.localeCompare(b, "en"));
}

/** Parse a detached document, retaining invalid references for safe resolution diagnostics. */
export function parseEnvironmentBindings(value: unknown): EnvironmentBindingsDocument {
  const invalid = () => new EnvironmentBindingError("ENVIRONMENT_BINDINGS_INVALID");
  try {
    if (!checkEnvironmentBindingsDocument(value)) throw invalid();
    const serialized = JSON.stringify(value);
    if (Buffer.byteLength(serialized, "utf8") > 4 * 1024 * 1024) {
      throw new EnvironmentBindingError("ENVIRONMENT_BINDINGS_TOO_LARGE");
    }
    const document: unknown = JSON.parse(serialized);
    if (!checkEnvironmentBindingsDocument(document)) throw invalid();
    if (Object.keys(document.environments).length > ENVIRONMENT_BINDINGS_LIMITS.environments) {
      throw new EnvironmentBindingError("ENVIRONMENT_BINDINGS_TOO_LARGE");
    }
    for (const [name, environment] of Object.entries(document.environments)) {
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(name) || /[\s\u0000-\u001f\u007f]/.test(name)) throw invalid();
      if (Object.keys(environment.bindings).length > ENVIRONMENT_BINDINGS_LIMITS.bindings) {
        throw new EnvironmentBindingError("ENVIRONMENT_BINDINGS_TOO_LARGE");
      }
      for (const resource of Object.keys(environment.bindings)) {
        if (resource.length === 0 || resource.length > 512 || /[\u0000-\u001f\u007f]/.test(resource)) throw invalid();
      }
    }
    return document;
  } catch (error) {
    if (error instanceof EnvironmentBindingError) throw error;
    throw invalid();
  }
}

function render(result: EnvironmentBindingsResult): string {
  const { projection, diagnostics } = result;
  return [
    `ENVIRONMENT ${projection.environment}`,
    ...projection.bindings.map((entry) => `  ${entry.resource} (${entry.kind}) -> ${entry.binding}`),
    ...(projection.omitted.resources > 0 ? [`  omitted: ${projection.omitted.resources} binding(s)`] : []),
    ...(diagnostics.length === 0
      ? []
      : ["", ...diagnostics.map((diagnostic) => `  [${diagnostic.code}] ${diagnostic.message}`)]),
  ].join("\n");
}

/** Count both actual output formats, including diagnostics and the console newline. */
function assertOutputBudget(result: EnvironmentBindingsResult): void {
  const json = JSON.stringify({ ...result.projection, diagnostics: result.diagnostics }, null, 2);
  if ([json, render(result)].some(output => Buffer.byteLength(output, "utf8") + 1 > ENVIRONMENT_BINDINGS_LIMITS.outputBytes)) {
    throw new EnvironmentBindingError("ENVIRONMENT_BINDINGS_TOO_LARGE");
  }
}

export function formatEnvironmentBindings(
  result: EnvironmentBindingsResult,
): string {
  assertOutputBudget(result);
  return render(result);
}

/** Resolve only own binding properties and reject invalid references without echoing them. */
export function resolveEnvironmentBindings(
  graph: ApplicationGraph,
  document: EnvironmentBindingsDocument,
  environment: string,
): EnvironmentBindingsResult {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(environment) || /[\s\u0000-\u001f\u007f]/.test(environment)) {
    throw new EnvironmentBindingError("ENVIRONMENT_BINDINGS_INVALID");
  }
  const validated = parseEnvironmentBindings(document);
  if (!Object.hasOwn(validated.environments, environment)) {
    throw new EnvironmentBindingError("ENVIRONMENT_BINDINGS_UNKNOWN_ENVIRONMENT");
  }
  const selected = validated.environments[environment]!;
  const resources = [...(graph.resources ?? [])].sort((a, b) => a.name.localeCompare(b.name, "en"));
  const declared = new Set(resources.map((resource) => resource.name));
  const diagnostics: EnvironmentBindingDiagnostic[] = [];
  const bindings: EnvironmentBindingEntry[] = [];

  for (const resource of resources) {
    const binding = Object.hasOwn(selected.bindings, resource.name) ? selected.bindings[resource.name] : undefined;
    if (binding === undefined) {
      diagnostics.push({
        code: "missing-environment-binding", severity: "error", environment, resource: resource.name,
        message: `Resource '${resource.name}' has no binding in environment '${environment}'`,
      });
      continue;
    }
    // Require a full-string match; references must not contain unconsumed input.
    if (referencePattern.exec(binding)?.[0] !== binding) {
      diagnostics.push({
        code: "invalid-environment-binding", severity: "error", environment, resource: resource.name,
        message: `Binding for '${resource.name}' in environment '${environment}' must be 'local' or a 'scheme:name' reference, not a URL or credential`,
      });
      continue;
    }
    bindings.push({ resource: resource.name, kind: resource.kind, binding });
  }

  for (const name of sortedKeys(selected.bindings)) {
    if (!declared.has(name)) {
      diagnostics.push({
        code: "unknown-environment-binding", severity: "error", environment, resource: name,
        message: `Environment '${environment}' binds '${name}', which is not a declared @InfraResource`,
      });
    }
  }

  const projected = bindings.slice(0, ENVIRONMENT_BINDINGS_LIMITS.resources);
  const result: EnvironmentBindingsResult = {
    projection: {
      schema: ENVIRONMENT_BINDINGS_PROJECTION_SCHEMA,
      environment,
      bindings: projected,
      omitted: { resources: bindings.length - projected.length },
      limits: ENVIRONMENT_BINDINGS_LIMITS,
    },
    diagnostics,
  };
  assertOutputBudget(result);
  return result;
}

/** Classification only. A name check is not proof of environment identity or isolation. */
export const RUNTIME_BINDINGS_SCHEMA = "supacloud.runtime-bindings.v1";
export type RuntimeBindingProfile = "fast" | "integration";
export type RuntimeBindingMode = "ephemeral" | "external";
const PRODUCTION_ENVIRONMENT = /^(?:prod|production|live|release)(?:[-_]|$)/i;

export interface RuntimeBindingEntry extends EnvironmentBindingEntry {
  mode: RuntimeBindingMode;
}

export interface RuntimeBindingsProjection {
  schema: typeof RUNTIME_BINDINGS_SCHEMA;
  profile: RuntimeBindingProfile;
  environment: string;
  credentials: "resolved-by-local-runner";
  bindings: RuntimeBindingEntry[];
  omitted: { resources: number };
  limits: typeof ENVIRONMENT_BINDINGS_LIMITS;
}

export interface RuntimeBindingsResult {
  projection: RuntimeBindingsProjection;
  diagnostics: EnvironmentBindingDiagnostic[];
}

function renderRuntime(result: RuntimeBindingsResult): string {
  const { projection, diagnostics } = result;
  return [
    `RUNTIME ${projection.profile} / ${projection.environment} (credentials: ${projection.credentials})`,
    ...projection.bindings.map(entry => `  ${entry.resource} (${entry.kind}) -> ${entry.binding} [${entry.mode}]`),
    ...(projection.omitted.resources > 0 ? [`  omitted: ${projection.omitted.resources} binding(s)`] : []),
    ...(diagnostics.length === 0 ? [] : ["", ...diagnostics.map(diagnostic => `  [${diagnostic.code}] ${diagnostic.message}`)]),
  ].join("\n");
}

function assertRuntimeBudget(result: RuntimeBindingsResult): void {
  const json = JSON.stringify({ ...result.projection, diagnostics: result.diagnostics }, null, 2);
  if ([json, renderRuntime(result)].some(output => Buffer.byteLength(output, "utf8") + 1 > ENVIRONMENT_BINDINGS_LIMITS.outputBytes)) {
    throw new EnvironmentBindingError("ENVIRONMENT_BINDINGS_TOO_LARGE");
  }
}

export function formatRuntimeBindings(result: RuntimeBindingsResult): string {
  assertRuntimeBudget(result);
  return renderRuntime(result);
}

/** Validate the full declaration set before applying any display limit. */
export function resolveRuntimeBindings(
  graph: ApplicationGraph,
  document: EnvironmentBindingsDocument,
  environment: string,
  profile: RuntimeBindingProfile,
): RuntimeBindingsResult {
  if (profile !== "fast" && profile !== "integration") {
    throw new EnvironmentBindingError("ENVIRONMENT_BINDINGS_INVALID");
  }
  if (PRODUCTION_ENVIRONMENT.test(environment)) {
    throw new EnvironmentBindingError("ENVIRONMENT_BINDINGS_PRODUCTION_FORBIDDEN");
  }
  const validated = parseEnvironmentBindings(document);
  const staticResult = resolveEnvironmentBindings(graph, validated, environment);
  const selected = validated.environments[environment]!;
  const diagnostics = [...staticResult.diagnostics];
  const bindings: RuntimeBindingEntry[] = [];
  // staticResult.projection.bindings is a display slice, never an authorization input.
  const resources = [...(graph.resources ?? [])].sort((a, b) => a.name.localeCompare(b.name, "en"));
  for (const resource of resources) {
    const binding = Object.hasOwn(selected.bindings, resource.name) ? selected.bindings[resource.name] : undefined;
    if (binding === undefined || referencePattern.exec(binding)?.[0] !== binding) continue;
    const local = binding === "local";
    if (!local && PRODUCTION_ENVIRONMENT.test(binding.slice(binding.indexOf(":") + 1))) {
      throw new EnvironmentBindingError("ENVIRONMENT_BINDINGS_PRODUCTION_FORBIDDEN");
    }
    if (profile === "fast" && !local) {
      diagnostics.push({
        code: "invalid-environment-binding", severity: "error", environment, resource: resource.name,
        message: `Profile 'fast' requires '${resource.name}' to bind to 'local'`,
      });
      continue;
    }
    bindings.push({ resource: resource.name, kind: resource.kind, binding, mode: local ? "ephemeral" : "external" });
  }
  const projected = bindings.slice(0, ENVIRONMENT_BINDINGS_LIMITS.resources);
  const result: RuntimeBindingsResult = {
    projection: {
      schema: RUNTIME_BINDINGS_SCHEMA, profile, environment,
      credentials: "resolved-by-local-runner", bindings: projected,
      omitted: { resources: bindings.length - projected.length }, limits: ENVIRONMENT_BINDINGS_LIMITS,
    },
    diagnostics,
  };
  assertRuntimeBudget(result);
  return result;
}

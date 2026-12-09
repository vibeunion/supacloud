import {
  OpenXmlTemplateError,
  type OpenXmlTemplateProcessor,
  type OpenXmlTemplateResult,
  type OpenXmlTemplateSpec,
} from "../src/openxml-template.js";
import type { TaskContext, TaskHandler } from "../src/queue-handler.js";

export interface OpenXmlTemplateSource {
  readonly operationId: string;
  readonly projectRef: string;
  readonly renderProfile: string;
  readonly artifactId: string;
  readonly revision: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sha256: string;
  readonly specId: string;
}

export interface OpenXmlTemplateDomain {
  /** Recheck tenant membership, template ownership, revision and feature enablement. */
  authorize(source: OpenXmlTemplateSource, context: TaskContext): Promise<boolean>;
  /** Bound the template download while streaming, before allocating a full source buffer. */
  readSource(source: OpenXmlTemplateSource, maxBytes: number, signal: AbortSignal): Promise<Uint8Array>;
  /** Load the application-owned fill specification for this operation. */
  readSpec(source: OpenXmlTemplateSource, signal: AbortSignal): Promise<OpenXmlTemplateSpec>;
  /** Fence attempts, deduplicate by operation/source/profile and publish a private artifact receipt. */
  publish(
    source: OpenXmlTemplateSource,
    result: OpenXmlTemplateResult,
    context: TaskContext,
  ): Promise<void>;
}

function decode(value: unknown): OpenXmlTemplateSource {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("OPENXML_TEMPLATE_INPUT_INVALID");
  }
  const fields = value as Record<string, unknown>;
  const keys = [
    "operationId", "projectRef", "renderProfile", "artifactId",
    "revision", "filename", "mimeType", "sha256", "specId",
  ] as const;
  if (
    Object.keys(fields).length !== keys.length
    || keys.some(key => typeof fields[key] !== "string" || !fields[key] || fields[key].length > 200)
    || Object.keys(fields).some(key => !(keys as readonly string[]).includes(key))
  ) {
    throw new Error("OPENXML_TEMPLATE_INPUT_INVALID");
  }
  return Object.freeze({
    operationId: String(fields.operationId),
    projectRef: String(fields.projectRef),
    renderProfile: String(fields.renderProfile),
    artifactId: String(fields.artifactId),
    revision: String(fields.revision),
    filename: String(fields.filename),
    mimeType: String(fields.mimeType),
    sha256: String(fields.sha256),
    specId: String(fields.specId),
  });
}

/**
 * The queue producer and operation receipt stay application-owned. This
 * handler plugs into createPgflowQueueWorker; it never starts a process itself.
 */
export function createOpenXmlTemplateTask(
  options: { projectRef: string; renderProfile: string; processor: OpenXmlTemplateProcessor },
  domain: OpenXmlTemplateDomain,
): TaskHandler<OpenXmlTemplateSource> {
  const { projectRef, renderProfile, processor } = options;
  const authorize = async (source: OpenXmlTemplateSource, context: TaskContext) => {
    context.signal.throwIfAborted();
    if (!processor.enabled) throw new OpenXmlTemplateError("OPENXML_TEMPLATE_DISABLED");
    if (
      source.projectRef !== projectRef
      || context.projectRef !== projectRef
      || source.renderProfile !== renderProfile
      || source.operationId !== context.idempotencyKey
    ) {
      return false;
    }
    return await domain.authorize(source, context) === true;
  };
  return {
    decode,
    authorize,
    async execute(value, context) {
      const source = decode(value);
      if (!await authorize(source, context)) {
        throw new OpenXmlTemplateError("OPENXML_TEMPLATE_FORBIDDEN");
      }
      context.signal.throwIfAborted();
      const bytes = await domain.readSource(
        source,
        processor.maxInputBytes ?? 500 * 1024 * 1024,
        context.signal,
      );
      context.signal.throwIfAborted();
      const spec = await domain.readSpec(source, context.signal);
      context.signal.throwIfAborted();
      const result = await processor.process({
        projectRef: source.projectRef,
        renderProfile: source.renderProfile,
        filename: source.filename,
        mimeType: source.mimeType,
        sha256: source.sha256,
        bytes,
        spec,
      }, context.signal);
      if (!await authorize(source, context)) {
        throw new OpenXmlTemplateError("OPENXML_TEMPLATE_FORBIDDEN");
      }
      context.signal.throwIfAborted();
      await domain.publish(source, result, context);
    },
  };
}

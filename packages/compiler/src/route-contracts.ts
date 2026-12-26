import type { ApplicationGraph, Diagnostic } from "./types";
import { COMPILER_DIAGNOSTIC_CODES } from "./validate";

/** Declaration coverage only; runtime decoding and database behavior require separate tests. */
export function inspectRouteContracts(graph: ApplicationGraph) {
  return graph.modules.flatMap((module) => module.controllers.flatMap((controller) =>
    controller.routes.map((route) => {
      const missing: Array<"body" | "params" | "query" | "headers" | "cookie" | "response"> = [];
      if ((route.hasBodyBinding || route.handlerParams?.some((param) => param.kind === "body")) && !route.body) missing.push("body");
      if ((route.pathParams?.length || route.paramBindings?.length
        || route.handlerParams?.some((param) => param.kind === "param")
        || /:[^/]+/.test(`${controller.path}/${route.path}`)) && !route.params) missing.push("params");
      if ((route.queryBindings?.length || route.handlerParams?.some((param) => param.kind === "query")) && !route.query) missing.push("query");
      if (route.handlerParams?.some((param) => param.kind === "headers") && !route.headers) missing.push("headers");
      if (route.handlerParams?.some((param) => param.kind === "cookie") && !route.cookie) missing.push("cookie");
      const hasTypedStream = route.sse !== undefined || route.ndjson !== undefined;
      const hasOutputSchema: boolean = Boolean((route.responses && Object.keys(route.responses).length > 0) || hasTypedStream);
      if (!hasOutputSchema && !["binary", "stream"].includes(route.contract?.response ?? "")) {
        missing.push("response");
      }
      const body = !route.body ? "missing" : route.contract?.body === "domain" ? "domain"
        : route.schemaKinds?.body === "opaque" ? "opaque" : "framework-declared";
      const streamOpaque = route.schemaKinds?.sse === "opaque" || route.schemaKinds?.ndjson === "opaque";
      const isDiscriminatedSse = Boolean(route.sse && typeof route.sse === "object");
      const sseEvents = isDiscriminatedSse && route.sse && typeof route.sse === "object"
        ? Object.keys(route.sse).sort()
        : undefined;
      const response = route.contract?.response ?? (
        hasTypedStream
          ? (streamOpaque ? "opaque" : (route.sse ? "sse-declared" : "ndjson-declared"))
          : route.nativeResponse
            ? "native-response-unclassified"
            : route.schemaKinds?.response === "opaque"
              ? "opaque"
              : !route.responses || Object.keys(route.responses).length === 0
                ? "missing"
                : "framework-declared"
      );
      const trustedJsonUnbacked: boolean =
        route.contract?.response === "trusted-json"
        && (
          route.nativeResponse === true
          || !hasOutputSchema
          || route.schemaKinds?.response === "opaque"
          || streamOpaque
        );
      return {
        module: module.name, controller: controller.className, handler: route.handler,
        method: route.method, path: `${controller.path}${route.path}`, file: controller.file,
        missing,
        trustedJsonUnbacked,
        validation: {
          body,
          response,
          schemas: route.schemaKinds ?? {},
          ...(sseEvents ? { sseEvents } : {}),
          evidence: route.contract?.evidence ?? null,
          verified: false as const,
          obligations: [
            "Exercise actual HTTP request and response boundaries.",
            ...(response === "opaque" ? ["Decode the response's business fields; an opaque schema accepts unvalidated output."] : []),
            ...(body === "domain" || body === "opaque" ? ["Prove invalid input is rejected by the domain before writes."] : []),
            ...(response === "native-json" || response === "native-response-unclassified"
              ? ["Validate serialized JSON explicitly; native Response bypasses framework response schemas."] : []),
            ...(response === "trusted-json"
              ? ["Ensure handler output originates from strongly-typed trusted domain/SQL models matching the declared schema."] : []),
            ...(response === "sse-declared"
              ? [
                  "Verify text/event-stream chunk framing, schema decoding, and stream cancellation cleanup.",
                  ...(isDiscriminatedSse
                    ? [`Verify discriminated SSE event names (${(sseEvents ?? []).join(", ")}), per-event payload schemas, and __error mid-stream error frames.`]
                    : []),
                ]
              : []),
            ...(response === "ndjson-declared"
              ? ["Verify application/x-ndjson newline-delimited chunk framing, schema decoding, and mid-stream error termination."]
              : []),
            ...(["binary", "stream"].includes(response) ? ["Test transport headers, access and bytes without JSON decoding."] : []),
          ],
        },
      };
    }),
  ));
}

export function validateRouteContracts(graph: ApplicationGraph): Diagnostic[] {
  return inspectRouteContracts(graph).flatMap((route): Diagnostic[] => {
    const diagnostics: Diagnostic[] = [];
    const subject = `${route.controller}.${route.handler} (${route.method} ${route.path})`;
    if (route.missing.length) diagnostics.push({
      severity: "error",
      code: "route-contract-required",
      file: route.file,
      message: `${subject} is missing contract declarations: ${route.missing.join(", ")}.`,
      suggestion: "Declare the missing schemas and test actual request/response decoding. An opaque schema is not proof of validation.",
    });
    const { body, response, schemas, evidence } = route.validation;
    const opaque = Object.entries(schemas).filter(([field, kind]) =>
      kind === "opaque" && !(field === "body" && body === "domain"),
    ).map(([field]) => field);
    if (opaque.length || response === "native-response-unclassified" || (route.trustedJsonUnbacked && route.missing.length === 0 && opaque.length === 0)) diagnostics.push({
      severity: "error",
      code: "route-contract-unverified",
      file: route.file,
      message: `${subject} has unchecked boundaries: ${[
        ...opaque,
        ...(response === "native-response-unclassified" ? ["native Response"] : []),
        ...(route.trustedJsonUnbacked && opaque.length === 0 ? ["trusted-json without concrete schema"] : []),
      ].join(", ")}.`,
      suggestion: "Use concrete non-opaque schemas. Explicitly classify native JSON, binary or stream output and test the actual boundary.",
    });
    if ((body === "domain" || ["native-json", "binary", "stream"].includes(response))
      && !evidence?.trim()) diagnostics.push({
      severity: "error",
      code: "route-contract-evidence-required",
      file: route.file,
      message: `${subject} delegates validation or uses native transport without a test evidence reference.`,
      suggestion: "Set contract.evidence to the boundary test path. This records an obligation, not proof that the test passed.",
    });
    return diagnostics.map((diagnostic) => {
      const metadata = COMPILER_DIAGNOSTIC_CODES[diagnostic.code];
      return metadata ? { ...diagnostic, errorCode: metadata.code, docsUrl: metadata.docsUrl } : diagnostic;
    });
  });
}

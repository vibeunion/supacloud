import { diffAsyncApiDocuments, type AsyncApiDiffResult, type AsyncApiDocument } from "./asyncapi";
import { diffOpenApiDocuments, type OpenApiDiffResult } from "./openapi-tools";

export interface ContractDiffChange {
  readonly surface: "openapi" | "asyncapi";
  readonly kind: "breaking" | "non-breaking";
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface ContractDiffReport {
  readonly version: 1;
  readonly ok: boolean;
  readonly breakingCount: number;
  readonly nonBreakingCount: number;
  readonly breaking: ContractDiffChange[];
  readonly changes: ContractDiffChange[];
  readonly openapi?: OpenApiDiffResult;
  readonly asyncapi?: AsyncApiDiffResult;
}

export interface DiffProjectContractsInput {
  readonly baselineOpenApi?: unknown;
  readonly currentOpenApi?: unknown;
  readonly baselineAsyncApi?: AsyncApiDocument;
  readonly currentAsyncApi?: AsyncApiDocument;
}

/**
 * Unifies OpenAPI 3.1 and AsyncAPI 3.0 breaking-change diffs into one CI gate report.
 */
export function diffProjectContracts(input: DiffProjectContractsInput): ContractDiffReport {
  const changes: ContractDiffChange[] = [];
  let openapi: OpenApiDiffResult | undefined;
  let asyncapi: AsyncApiDiffResult | undefined;

  if (input.baselineOpenApi !== undefined && input.currentOpenApi !== undefined) {
    openapi = diffOpenApiDocuments(input.baselineOpenApi, input.currentOpenApi);
    for (const item of openapi.changes) {
      changes.push({
        surface: "openapi",
        kind: item.kind,
        code: item.code,
        path: item.path,
        message: item.message,
      });
    }
  }

  if (input.baselineAsyncApi !== undefined && input.currentAsyncApi !== undefined) {
    asyncapi = diffAsyncApiDocuments(input.baselineAsyncApi, input.currentAsyncApi);
    for (const item of asyncapi.changes) {
      changes.push({
        surface: "asyncapi",
        kind: item.kind,
        code: item.code,
        path: item.path,
        message: item.message,
      });
    }
  }

  const breaking = changes.filter((item) => item.kind === "breaking");
  return {
    version: 1,
    ok: breaking.length === 0,
    breakingCount: breaking.length,
    nonBreakingCount: changes.length - breaking.length,
    breaking,
    changes,
    ...(openapi ? { openapi } : {}),
    ...(asyncapi ? { asyncapi } : {}),
  };
}

export function formatContractDiffReport(report: ContractDiffReport): string {
  if (report.changes.length === 0) {
    return "Contract diff passed: no OpenAPI or AsyncAPI changes detected.";
  }
  const header = report.ok
    ? `Contract diff passed (${report.nonBreakingCount} non-breaking change(s)).`
    : `Contract diff BLOCKED: ${report.breakingCount} breaking change(s), ${report.nonBreakingCount} non-breaking change(s).`;
  const lines = report.changes.map(
    (item) => `- [${item.surface}/${item.kind.toUpperCase()}] ${item.code} (${item.path}): ${item.message}`,
  );
  return [header, ...lines].join("\n");
}

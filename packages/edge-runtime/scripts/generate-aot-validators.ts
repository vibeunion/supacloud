import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { renderTypeBoxValidatorsModule } from "../../compiler/src/typebox-aot";
import {
  EdgeFunctionNameParamSchema,
  EdgeProjectFunctionParamsSchema,
  EdgeProjectRefParamSchema,
  ImmutableFunctionVersionMetadataSchema,
  ProjectReleasePreheatBodySchema,
  ProjectReleasePreheatParamsSchema,
} from "../aot-schemas";

export function renderEdgeRuntimeAotValidators(): string {
  return renderTypeBoxValidatorsModule([
    {
      exportName: "checkProjectReleasePreheatParams",
      schema: ProjectReleasePreheatParamsSchema,
      typeImport: { symbol: "ProjectReleasePreheatParams", from: "../aot-schemas" },
    },
    {
      exportName: "checkProjectReleasePreheatBody",
      schema: ProjectReleasePreheatBodySchema,
      typeImport: { symbol: "ProjectReleasePreheatBody", from: "../aot-schemas" },
    },
    {
      exportName: "checkEdgeProjectParam",
      schema: EdgeProjectRefParamSchema,
      typeImport: { symbol: "EdgeProjectRefParam", from: "../aot-schemas" },
    },
    {
      exportName: "checkEdgeProjectFunctionParams",
      schema: EdgeProjectFunctionParamsSchema,
      typeImport: { symbol: "EdgeProjectFunctionParams", from: "../aot-schemas" },
    },
    {
      exportName: "checkEdgeFunctionNameParam",
      schema: EdgeFunctionNameParamSchema,
      typeImport: { symbol: "EdgeFunctionNameParam", from: "../aot-schemas" },
    },
    {
      exportName: "checkImmutableFunctionVersionMetadata",
      schema: ImmutableFunctionVersionMetadataSchema,
      typeImport: { symbol: "ImmutableFunctionVersionMetadata", from: "../aot-schemas" },
    },
  ]);
}

if (import.meta.main) {
  const outPath = resolve(import.meta.dir, "../generated/aot-validators.ts");
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, renderEdgeRuntimeAotValidators(), "utf8");
  console.log(`Generated ${outPath}`);
}

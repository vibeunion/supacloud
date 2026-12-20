import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "../../packages/db/dist/typescript.js";
import {
  extractStaticSchemaFromDeclaration,
  renderApplication,
  routeSchemaGraphKey,
  verifyZeroEvalEdgeBundle,
} from "../../packages/compiler/dist/index.js";

// I have nothing but my burger and I want nothing more
// Use the release compiler to extract route schemas from controller.ts AST and
// emit static TypeBox Code() route validators plus direct positional invokers.
const root = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(root, "generated");
const controllerPath = resolve(root, "controller.ts");
const controllerSource = await readFile(controllerPath, "utf8");
const sourceFile = await ts.createSourceFile(
  controllerPath,
  controllerSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
);

const declarations = new Map();
for (const statement of sourceFile.statements) {
  if (!ts.isVariableStatement(statement)) continue;
  for (const declaration of statement.declarationList.declarations) {
    if (ts.isIdentifier(declaration.name)) {
      declarations.set(declaration.name.text, declaration);
    }
  }
}

const resolveIdentifier = async (identifier) => declarations.get(identifier.text);
const routeSchemas = {};
for (const symbol of ["Params", "Body"]) {
  const extracted = await extractStaticSchemaFromDeclaration(declarations.get(symbol), resolveIdentifier);
  if (extracted.kind !== "resolved") {
    throw new Error(`Failed to statically extract ${symbol} from controller.ts: ${extracted.reason}`);
  }
  routeSchemas[routeSchemaGraphKey("controller", symbol)] = extracted.schema;
}

const { applicationCode } = renderApplication({
  externalTokens: [],
  routeSchemas,
  modules: [{
    name: "framework-comparison", className: "BenchmarkModule", file: "controller.ts", line: 1,
    imports: [], providers: [], commands: [], queries: [], exports: [],
    controllers: [{
      className: "BenchmarkController", path: "", scope: "application", deps: [],
      file: "controller.ts", importPath: "controller", schemaImports: { Params: "controller", Body: "controller" },
      routes: [
        { method: "GET", path: "/json", handler: "json" },
        { method: "GET", path: "/params/:id", handler: "params", params: "Params",
          pathParams: ["id"], paramBindings: ["id"], handlerParams: [{ kind: "param", name: "id" }] },
        { method: "POST", path: "/echo", handler: "echo", body: "Body", handlerParams: [{ kind: "body", name: "body" }] },
      ],
    }],
  }],
}, { rootDir: root, outDir, hostTarget: "bun-native", omitRuntimeSchemas: false, generateRouteValidators: true, generateRouteDecoders: true });

for (const expectedValidator of ["__aotValidate_Params", "__aotValidate_Body"]) {
  if (!applicationCode.includes(expectedValidator)) {
    throw new Error(`Generated application.ts is missing static TypeBox AOT validator ${expectedValidator}`);
  }
}
verifyZeroEvalEdgeBundle(applicationCode, "generated/application.ts");

await mkdir(outDir, { recursive: true });
await writeFile(resolve(outDir, "application.ts"), applicationCode);

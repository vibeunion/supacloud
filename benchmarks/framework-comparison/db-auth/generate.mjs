import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "../../../packages/db/dist/typescript.js";
import {
  extractStaticSchemaFromDeclaration,
  renderApplication,
  routeSchemaGraphKey,
  verifyZeroEvalEdgeBundle,
} from "../../../packages/compiler/dist/index.js";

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
for (const symbol of ["LoginBody", "ProfileUpdateBody", "LoginResponse", "ProfileResponse"]) {
  const extracted = await extractStaticSchemaFromDeclaration(declarations.get(symbol), resolveIdentifier);
  if (extracted.kind !== "resolved") {
    throw new Error(`Failed to statically extract ${symbol} from db-auth/controller.ts: ${extracted.reason}`);
  }
  routeSchemas[routeSchemaGraphKey("controller", symbol)] = extracted.schema;
}

const { applicationCode } = renderApplication({
  externalTokens: [],
  routeSchemas,
  modules: [{
    name: "db-auth-benchmark",
    className: "AuthBenchmarkModule",
    file: "controller.ts",
    line: 1,
    imports: [],
    providers: [],
    commands: [],
    queries: [],
    exports: [],
    controllers: [{
      className: "AuthBenchmarkController",
      path: "/auth",
      scope: "application",
      deps: [],
      file: "controller.ts",
      importPath: "controller",
      schemaImports: {
        LoginBody: "controller",
        ProfileUpdateBody: "controller",
        LoginResponse: "controller",
        ProfileResponse: "controller",
      },
      routes: [
        {
          method: "POST",
          path: "/login",
          handler: "login",
          auth: "public",
          body: "LoginBody",
          responses: { 200: "LoginResponse" },
          handlerParams: [{ kind: "body", name: "body" }],
        },
        {
          method: "GET",
          path: "/me",
          handler: "me",
          auth: "authenticated",
          responses: { 200: "ProfileResponse" },
          handlerParams: [{ kind: "context", name: "ctx" }],
        },
        {
          method: "POST",
          path: "/profile",
          handler: "updateProfile",
          auth: "permission",
          permission: "profile:write",
          body: "ProfileUpdateBody",
          responses: { 200: "ProfileResponse" },
          handlerParams: [
            { kind: "body", name: "body" },
            { kind: "context", name: "ctx" },
          ],
        },
      ],
    }],
  }],
}, {
  rootDir: root,
  outDir,
  hostTarget: "bun-native",
  omitRuntimeSchemas: false,
  generateRouteValidators: true,
  generateRouteDecoders: true,
  generateResponseSerializers: true,
});

for (const expectedSymbol of ["__aotValidate_LoginBody", "__aotValidate_ProfileUpdateBody", "__aotSerialize_ProfileResponse"]) {
  if (!applicationCode.includes(expectedSymbol)) {
    throw new Error(`Generated db-auth/generated/application.ts is missing static AOT artifact ${expectedSymbol}`);
  }
}
verifyZeroEvalEdgeBundle(applicationCode, "db-auth/generated/application.ts");

await mkdir(outDir, { recursive: true });
await writeFile(resolve(outDir, "application.ts"), applicationCode);

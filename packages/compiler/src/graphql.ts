import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { relative, sep } from "node:path";
import {
  buildClientSchema,
  buildSchema,
  concatAST,
  getNamedType,
  GraphQLError,
  isObjectType,
  Kind,
  parse,
  print,
  printSchema,
  separateOperations,
  Source,
  specifiedRules,
  NoUnusedFragmentsRule,
  validate,
  validateSchema,
  type DocumentNode,
  type FragmentDefinitionNode,
  type GraphQLObjectType,
  type GraphQLSchema,
  type IntrospectionQuery,
  type SelectionSetNode,
} from "graphql";
import { codegen } from "@graphql-codegen/core";
import * as operations from "@graphql-codegen/typescript-operations";
import type { CompileOptions, Diagnostic, GraphqlContractSummary } from "./types";
import { GRAPHQL_CLIENT_SOURCE } from "./graphql-client";
import { graphqlInputPaths } from "./graphql-inputs";
import { assertGraphqlOptions } from "./graphql-options";
import { renderGraphqlValidators, type GraphqlOperationKind } from "./graphql-runtime";
import { graphqlSchemaHashes } from "./graphql-schema-hashes";

export interface GraphqlArtifacts {
  diagnostics: Diagnostic[];
  files: Record<string, string>;
  contract?: GraphqlContractSummary;
}

function persistedOperationHash(document: DocumentNode): string {
  return createHash("sha256").update(print(document)).digest("hex");
}

function sdkMethodName(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

function stripHasuraRootSuffix(name: string): string {
  for (const suffix of ["_by_pk", "_aggregate", "_connection"]) {
    if (name.length > suffix.length && name.endsWith(suffix)) {
      return name.slice(0, -suffix.length);
    }
  }
  return name;
}

function collectKnownTableTypes(schema: GraphQLSchema): ReadonlySet<string> {
  const tables = new Set<string>();
  const queryFields = schema.getQueryType()?.getFields();
  if (!queryFields) return tables;
  for (const [fieldName, fieldDef] of Object.entries(queryFields)) {
    const namedType = getNamedType(fieldDef.type);
    if (!isObjectType(namedType)) continue;
    const typeName = namedType.name;
    if (
      typeName.endsWith("_aggregate")
      || typeName.endsWith("_connection")
      || typeName.endsWith("_edge")
      || typeName === "PageInfo"
    ) {
      continue;
    }
    const baseField = stripHasuraRootSuffix(fieldName);
    if (baseField === typeName || fieldName === typeName || fieldName.endsWith("_by_pk")) {
      tables.add(typeName);
    } else {
      tables.add(typeName);
    }
  }
  return tables;
}

function resolveTableFromNameAndType(
  rawName: string,
  namedTypeName: string | undefined,
  knownTables: ReadonlySet<string>,
): string | null {
  if (namedTypeName) {
    if (knownTables.has(namedTypeName)) return namedTypeName;
    const strippedType = stripHasuraRootSuffix(namedTypeName);
    if (knownTables.has(strippedType)) return strippedType;
  }
  const strippedField = stripHasuraRootSuffix(rawName);
  if (knownTables.has(strippedField)) return strippedField;
  return null;
}

/**
 * Statically extracts sorted, deduplicated PostgreSQL table dependencies from a
 * validated GraphQL operation document (expanding named fragments and traversing
 * nested relationship selections as well as `_by_pk`/`_aggregate`/`_connection` roots).
 */
export function extractGraphqlOperationTables(
  schema: GraphQLSchema,
  document: DocumentNode,
): readonly string[] {
  const knownTables = collectKnownTableTypes(schema);
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of document.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(def.name.value, def);
    }
  }
  const found = new Set<string>();
  const queryType = schema.getQueryType() ?? undefined;
  const mutationType = schema.getMutationType() ?? undefined;

  const walk = (
    parentType: GraphQLObjectType | undefined,
    selectionSet: SelectionSetNode | undefined,
    isRoot: boolean,
    visitedFragments: Set<string>,
  ): void => {
    if (!selectionSet || !parentType) return;
    const fields = parentType.getFields();
    for (const sel of selectionSet.selections) {
      if (sel.kind === Kind.FIELD) {
        const fieldName = sel.name.value;
        if (fieldName.startsWith("__")) continue;
        const fieldDef = fields[fieldName];
        if (!fieldDef) continue;
        const namedType = getNamedType(fieldDef.type);
        const typeName = isObjectType(namedType) ? namedType.name : undefined;
        if (isRoot) {
          const table = resolveTableFromNameAndType(fieldName, typeName, knownTables);
          if (table) {
            found.add(table);
          } else {
            const fallback = stripHasuraRootSuffix(fieldName);
            if (fallback) found.add(fallback);
          }
        } else if (typeName) {
          const table = resolveTableFromNameAndType(fieldName, typeName, knownTables);
          if (table) found.add(table);
        }
        if (isObjectType(namedType) && sel.selectionSet) {
          walk(namedType, sel.selectionSet, false, visitedFragments);
        }
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const target = sel.typeCondition
          ? schema.getType(sel.typeCondition.name.value)
          : parentType;
        if (isObjectType(target)) {
          walk(target, sel.selectionSet, isRoot, visitedFragments);
        }
      } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
        const fragName = sel.name.value;
        if (visitedFragments.has(fragName)) continue;
        const frag = fragments.get(fragName);
        if (!frag) continue;
        visitedFragments.add(fragName);
        const target = schema.getType(frag.typeCondition.name.value);
        if (isObjectType(target)) {
          walk(target, frag.selectionSet, isRoot, visitedFragments);
        }
      }
    }
  };

  for (const def of document.definitions) {
    if (def.kind !== Kind.OPERATION_DEFINITION) continue;
    const rootType = def.operation === "mutation" ? mutationType : queryType;
    if (rootType && def.operation !== "subscription") {
      walk(rootType, def.selectionSet, true, new Set<string>());
    }
  }
  return [...found].sort((a, b) => a.localeCompare(b));
}

/** Offline only: schema authority and role selection belong to the explicit snapshot workflow. */
export async function renderGraphql(options: CompileOptions): Promise<GraphqlArtifacts> {
  const result: GraphqlArtifacts = { diagnostics: [], files: {} };
  if (!options.graphql) return result;
  try {
    assertGraphqlOptions(options.graphql);
  } catch (error) {
    result.diagnostics.push({
      code: "graphql-config-invalid",
      severity: "error",
      message: error instanceof Error ? error.message : String(error),
      suggestion: "Use a local role-scoped snapshot exported by graphql-schema. Change database declarations and re-export; author only queries and fragments.",
    });
    return result;
  }
  const paths = graphqlInputPaths(options);
  const schemaPath = paths[0]!;
  const localPath = (path: string): string => relative(options.rootDir, path).split(sep).join("/");
  const contract: GraphqlContractSummary = {
    schema: localPath(schemaPath),
    mode: options.graphql.mutations ? "query-mutation" : "query-only",
    documents: paths.slice(1).map(localPath),
    operations: [],
  };
  const operationKinds = new Map<string, GraphqlOperationKind>();
  result.contract = contract;
  const diagnostic = (code: string, error: unknown, file?: string): void => {
    const gql = error instanceof GraphQLError ? error : undefined;
    const source = gql?.source?.name ?? gql?.nodes?.[0]?.loc?.source.name ?? file;
    result.diagnostics.push({
      severity: "error",
      code,
      message: error instanceof Error ? error.message : String(error),
      ...(source === undefined ? {} : { file: localPath(source) }),
      ...(gql?.locations?.[0]?.line === undefined ? {} : { line: gql.locations[0].line }),
      suggestion: "Update the role-scoped local schema snapshot or correct the query, then recompile.",
    });
  };
  let schema: GraphQLSchema;
  let schemaContent: string;
  try {
    schemaContent = await readFile(schemaPath, "utf8");
    Object.assign(contract, graphqlSchemaHashes(schemaContent));
    if (schemaPath.endsWith(".json")) {
      const json = JSON.parse(schemaContent) as { data?: IntrospectionQuery; __schema?: unknown };
      schema = buildClientSchema((json.data ?? json) as IntrospectionQuery);
    } else {
      schema = buildSchema(new Source(schemaContent, schemaPath));
    }
    for (const error of validateSchema(schema)) diagnostic("graphql-schema-invalid", error, schemaPath);
  } catch (error) {
    diagnostic("graphql-schema-invalid", error, schemaPath);
    return result;
  }
  if (result.diagnostics.length) return result;
  const documents: Array<{ location: string; document: DocumentNode }> = [];
  for (const path of paths.slice(1)) {
    try {
      documents.push({ location: path, document: parse(new Source(await readFile(path, "utf8"), path)) });
    } catch (error) {
      diagnostic("graphql-document-invalid", error, path);
    }
  }
  if (result.diagnostics.length) return result;
  if (!documents.length) {
    diagnostic("graphql-documents-missing", new Error("No GraphQL query documents matched the configured patterns."), schemaPath);
    return result;
  }
  const combined = concatAST(documents.map(({ document }) => document));
  const queryEntries = contract.operations;
  for (const definition of combined.definitions) {
    if (definition.kind !== Kind.OPERATION_DEFINITION && definition.kind !== Kind.FRAGMENT_DEFINITION) {
      diagnostic("graphql-document-invalid", new GraphQLError("Query documents may contain only operations and fragments.", { nodes: definition }));
    }
    if (definition.kind !== Kind.OPERATION_DEFINITION) continue;
    if (definition.operation === "subscription") {
      result.diagnostics.push({
        severity: "error",
        code: "graphql-query-only",
        message: "GraphQL subscriptions are not supported by the HTTP contract compiler. Use the governed Realtime transport for subscriptions.",
        ...(definition.loc ? { file: localPath(definition.loc.source.name) } : {}),
        ...(definition.loc?.startToken.line === undefined ? {} : { line: definition.loc.startToken.line }),
        suggestion: "Remove this subscription from the GraphQL documents and use the supported Realtime contract.",
      });
    } else if (definition.operation === "mutation" && !options.graphql.mutations) {
      result.diagnostics.push({
        severity: "error",
        code: "graphql-query-only",
        message: "GraphQL mutations are disabled by default. Set graphql.mutations to true only after reviewing database grants, RLS, audit and idempotency behavior.",
        ...(definition.loc ? { file: localPath(definition.loc.source.name) } : {}),
        ...(definition.loc?.startToken.line === undefined ? {} : { line: definition.loc.startToken.line }),
        suggestion: "Keep business writes in the governed Command API, or explicitly opt in with graphql.mutations: true.",
      });
    }
    if (!definition.name) {
      diagnostic("graphql-operation-name-required", new GraphQLError("Name each query to generate a stable client method.", { nodes: definition }));
    } else {
      if (definition.operation !== "subscription") {
        operationKinds.set(definition.name.value, definition.operation);
      }
      queryEntries.push({
        name: definition.name.value,
        file: localPath(definition.loc!.source.name),
        line: definition.loc!.startToken.line,
      });
    }
  }
  // Fragment-only files are valid inputs for incremental authoring. A fragment
  // can be temporarily unused while an operation is being edited; schema and
  // operation validation must still remain strict.
  for (const error of validate(
    schema,
    combined,
    specifiedRules.filter(rule => rule !== NoUnusedFragmentsRule),
  )) diagnostic("graphql-validation", error);
  if (result.diagnostics.length) return result;
  try {
    const config = {
      useTypeImports: true,
      nonOptionalTypename: false,
      enumType: "string-literal",
      namingConvention: "keep",
      dedupeOperationSuffix: false,
      omitOperationSuffix: false,
      defaultScalarType: "unknown",
      scalars: {
        ID: { input: "string", output: "string" },
        vector: { input: "readonly number[] | string", output: "number[] | string" },
        halfvec: { input: "readonly number[] | string", output: "number[] | string" },
        sparsevec: { input: "string", output: "string" },
        ...options.graphql.scalars,
      },
    } satisfies operations.TypeScriptDocumentsPluginConfig;
    const generated = await codegen({
      filename: "graphql.ts",
      schema: parse(printSchema(schema)),
      schemaAst: schema,
      documents,
      config,
      // Operations v6 owns referenced enums and inputs as well as operation types.
      plugins: [{ operations: {} }],
      pluginMap: { operations },
    });
    const separated = separateOperations(combined);
    const operationTables = new Map<string, readonly string[]>();
    for (const [name, document] of Object.entries(separated)) {
      operationTables.set(name, extractGraphqlOperationTables(schema, document));
    }
    for (const entry of queryEntries) {
      const tables = operationTables.get(entry.name);
      if (tables) entry.tables = tables;
    }
    const methods = Object.entries(separated).sort(([a], [b]) => a.localeCompare(b)).map(([name, document]) => {
      const operation = document.definitions.find((node) => node.kind === Kind.OPERATION_DEFINITION);
      if (!operation || operation.kind !== Kind.OPERATION_DEFINITION) throw new Error("Missing query operation");
      const suffix = operation.operation === "mutation" ? "Mutation" : "Query";
      const required = operation.variableDefinitions?.some((variable) =>
        variable.type.kind === Kind.NON_NULL_TYPE && !variable.defaultValue);
    return `    async ${sdkMethodName(name)}(variables${required ? "" : "?"}: ${name}${suffix}Variables, options?: C): Promise<${name}${suffix}> {
      return parse${name}${suffix}(await requester(${JSON.stringify(print(document))}, variables, options, {
        name: ${JSON.stringify(name)}, sha256: ${JSON.stringify(persistedOperationHash(document))},
      }));
    }`;
    });
    const tableMapEntries = [...operationTables.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, tables]) => `  ${JSON.stringify(name)}: ${JSON.stringify(tables)}`);
    const tablesConst = `
export const GRAPHQL_OPERATION_TABLES: Readonly<Record<string, readonly string[]>> = {
${tableMapEntries.join(",\n")}
};
`;
    const facade = `
export type Requester<C> = (
  query: string, variables?: unknown, options?: C, operation?: GraphqlOperationMetadata,
) => Promise<unknown>;
export function getSdk<C>(requester: Requester<C>) {
  return {
${methods.join(",\n")}
  };
}
`;
    const validators = (await renderGraphqlValidators(generated, queryEntries.map((entry) => entry.name), operationKinds));
    result.files["graphql.ts"] = "// GENERATED BY @supacloud/compiler. DO NOT EDIT.\n"
      + generated + validators + tablesConst + facade + GRAPHQL_CLIENT_SOURCE;
    if (options.graphql.typedDocuments) {
      const typedDocuments = await import("@graphql-codegen/typed-document-node");
      result.files["graphql.documents.ts"] = "// GENERATED BY @supacloud/compiler. DO NOT EDIT.\n" + await codegen({
        filename: "graphql.documents.ts",
        schema: parse(printSchema(schema)),
        schemaAst: schema,
        documents,
        config,
        plugins: [{ operations: {} }, { typedDocuments: {} }],
        pluginMap: { operations, typedDocuments },
      });
    }
    result.files["graphql.manifest.json"] = JSON.stringify({
      version: 1,
      mode: options.graphql.mutations ? "query-mutation" : "query-only",
      ...contract,
      operations: queryEntries.sort((a, b) => a.name.localeCompare(b.name)),
      persisted_operations: Object.entries(separated)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, document]) => ({
          name,
          sha256: persistedOperationHash(document),
          tables: operationTables.get(name) ?? [],
          query: print(document),
        })),
    }, null, 2) + "\n";
  } catch (error) {
    diagnostic("graphql-generation-failed", error);
  }
  return result;
}

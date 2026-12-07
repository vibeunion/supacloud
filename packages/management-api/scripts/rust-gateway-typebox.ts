/**
 * Generate TypeBox modules from schemars snapshots.
 *
 *   bun packages/management-api/scripts/rust-gateway-typebox.ts --check
 *   bun packages/management-api/scripts/rust-gateway-typebox.ts --write
 *
 * The Rust snapshot test is the other half of the drift check: it fails when
 * `contracts/wire.schema.json` no longer matches `#[derive(JsonSchema)]`.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const repoRoot = join(import.meta.dir, "../../..");

export const rustGatewayContracts = [
  {
    id: "jit-gateway",
    schemaPath: "crates/jit-gateway/contracts/wire.schema.json",
    outputPath: "packages/management-api/src/contracts/rust/jit-gateway.ts",
  },
  {
    id: "realtime-gateway",
    schemaPath: "crates/realtime-gateway/contracts/wire.schema.json",
    outputPath: "packages/management-api/src/contracts/rust/realtime-gateway.ts",
  },
] as const;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Schema = { [key: string]: Json };

const IGNORED = new Set([
  "$schema", "$id", "$comment", "title", "description", "default", "examples", "deprecated",
]);

export function renderRustGatewayModule(document: Schema, schemaPath: string): string {
  const contracts = document["contracts"];
  if (!contracts || typeof contracts !== "object" || Array.isArray(contracts)) {
    throw new Error(`${schemaPath} is missing a contracts object`);
  }
  const entries = contracts as Record<string, Schema>;
  const names = new Set(Object.keys(entries));
  const lines = [
    `// Generated from ${schemaPath} by packages/management-api/scripts/rust-gateway-typebox.ts.`,
    "// Source of truth: Rust structs annotated with #[derive(JsonSchema)] and #[serde(...)].",
    "// Do not edit. Regenerate with: bun packages/management-api/scripts/rust-gateway-typebox.ts --write",
    "",
    'import { Type, type Static } from "typebox";',
    "",
  ];
  for (const name of order(entries, names)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`unsafe contract name ${name}`);
    lines.push(`export const ${name} = ${render(entries[name]!, entries[name]!, names, name)};`);
    lines.push(`export type ${name} = Static<typeof ${name}>;`);
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function order(entries: Record<string, Schema>, names: Set<string>): string[] {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const result: string[] = [];
  const visit = (name: string): void => {
    if (visited.has(name)) return;
    if (visiting.has(name)) throw new Error(`contract cycle at ${name}`);
    visiting.add(name);
    for (const dependency of dependencies(entries[name]!, names)) visit(dependency);
    visiting.delete(name);
    visited.add(name);
    result.push(name);
  };
  for (const name of names) visit(name);
  return result;
}

function dependencies(schema: Schema, names: Set<string>): string[] {
  const found: string[] = [];
  walk(schema, (node) => {
    const reference = refName(node);
    if (reference && names.has(reference) && !found.includes(reference)) found.push(reference);
  });
  return found;
}

function walk(node: Json, visit: (schema: Schema) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  visit(node as Schema);
  for (const value of Object.values(node)) walk(value, visit);
}

function refName(node: Schema): string | undefined {
  const reference = node["$ref"];
  if (typeof reference !== "string") return undefined;
  const name = reference.split("/").pop();
  if (!name || !reference.startsWith("#/$defs/")) throw new Error(`unsupported $ref ${reference}`);
  return name;
}

function render(node: Schema, root: Schema, contracts: Set<string>, label: string): string {
  const reference = refName(node);
  if (reference) {
    know(node, ["$ref"], label);
    if (contracts.has(reference)) return reference;
    const target = (root["$defs"] as Schema | undefined)?.[reference];
    if (!target || typeof target !== "object" || Array.isArray(target)) {
      throw new Error(`${label} is missing $defs/${reference}`);
    }
    return render(target as Schema, root, contracts, `${label}.${reference}`);
  }
  if (Array.isArray(node["oneOf"])) {
    know(node, ["oneOf"], label);
    return union(node["oneOf"], root, contracts, label, "oneOf");
  }
  if (Array.isArray(node["anyOf"])) {
    know(node, ["anyOf"], label);
    return union(node["anyOf"], root, contracts, label, "anyOf");
  }
  if ("const" in node) {
    know(node, ["const", "type"], label);
    return `Type.Literal(${literal(node["const"])})`;
  }
  if (Array.isArray(node["enum"])) {
    know(node, ["enum", "type"], label);
    const members = node["enum"].map((item, index) => item === null
      ? "Type.Null()"
      : `Type.Literal(${literal(item, `${label}.enum[${index}]`)})`);
    return joinUnion(members);
  }
  const types = schemaTypes(node);
  if (types.length > 1) {
    return joinUnion(types.map((type) => render({ ...node, type }, root, contracts, label)));
  }
  const type = types[0];
  if (type === "null") return "Type.Null()";
  if (type === "string") {
    know(node, ["type", "minLength", "maxLength", "pattern", "format"], label);
    return stringExpr(node);
  }
  if (type === "boolean") {
    know(node, ["type"], label);
    return "Type.Boolean()";
  }
  if (type === "integer" || type === "number") {
    know(node, ["type", "format", "minimum", "maximum"], label);
    if ("exclusiveMinimum" in node || "exclusiveMaximum" in node) {
      throw new Error(`${label} uses an exclusive numeric bound`);
    }
    return numberExpr(node, type);
  }
  if (type === "array") {
    know(node, ["type", "items", "minItems", "maxItems"], label);
    return arrayExpr(node, root, contracts, label);
  }
  if (type === "object" || node["properties"]) {
    know(node, ["type", "properties", "required", "additionalProperties"], label);
    return objectExpr(node, root, contracts, label);
  }
  throw new Error(`unsupported schema at ${label}: ${JSON.stringify(node).slice(0, 240)}`);
}

function union(items: Json, root: Schema, contracts: Set<string>, label: string, keyword: string): string {
  if (!Array.isArray(items)) throw new Error(`${label} ${keyword} is not an array`);
  return joinUnion(items.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`${label} ${keyword}[${index}] is not an object`);
    }
    return render(item as Schema, root, contracts, `${label}.${keyword}[${index}]`);
  }));
}

function joinUnion(members: string[]): string {
  if (members.length === 0) throw new Error("empty union");
  if (members.length === 1) return members[0]!;
  return `Type.Union([\n${members.map((member) => indent(member, 1)).join(",\n")},\n])`;
}

function stringExpr(node: Schema): string {
  const options: string[] = [];
  for (const key of ["minLength", "maxLength"] as const) {
    const value = node[key];
    if (typeof value === "number") options.push(`${key}: ${value}`);
  }
  if (typeof node["pattern"] === "string") options.push(`pattern: ${JSON.stringify(node["pattern"])}`);
  if (options.length === 0) return "Type.String()";
  return `Type.String({ ${options.join(", ")} })`;
}

function numberExpr(node: Schema, type: "integer" | "number"): string {
  const options: string[] = [];
  for (const key of ["minimum", "maximum"] as const) {
    const value = node[key];
    if (typeof value !== "number") continue;
    if (!Number.isSafeInteger(value)) continue;
    options.push(`${key}: ${value}`);
  }
  const fn = type === "integer" ? "Type.Integer" : "Type.Number";
  if (options.length === 0) return `${fn}()`;
  return `${fn}({ ${options.join(", ")} })`;
}

function arrayExpr(node: Schema, root: Schema, contracts: Set<string>, label: string): string {
  const items = node["items"];
  if (items === undefined || items === true) return "Type.Array(Type.Unknown())";
  if (items === false || Array.isArray(items) || typeof items !== "object") {
    throw new Error(`${label} has an unsupported items schema`);
  }
  return `Type.Array(${render(items as Schema, root, contracts, `${label}.items`)})`;
}

function objectExpr(node: Schema, root: Schema, contracts: Set<string>, label: string): string {
  const required = new Set(Array.isArray(node["required"])
    ? node["required"].filter((item): item is string => typeof item === "string")
    : []);
  const properties = node["properties"];
  const fields: string[] = [];
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    for (const [key, value] of Object.entries(properties)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${label}.${key} is not an object schema`);
      }
      let rendered = render(value as Schema, root, contracts, `${label}.${key}`);
      if (!required.has(key)) rendered = `Type.Optional(${rendered})`;
      fields.push(`${JSON.stringify(key)}: ${rendered}`);
    }
  }
  const body = fields.length === 0
    ? "{}"
    : `{\n${fields.map((field) => indent(field, 1)).join(",\n")},\n}`;
  if (node["additionalProperties"] === false) {
    return `Type.Object(${body}, { additionalProperties: false })`;
  }
  if (node["additionalProperties"] !== undefined && node["additionalProperties"] !== true) {
    throw new Error(`${label} has schema-valued additionalProperties`);
  }
  return `Type.Object(${body})`;
}

function schemaTypes(node: Schema): string[] {
  const type = node["type"];
  if (typeof type === "string") return [type];
  if (Array.isArray(type) && type.every((item) => typeof item === "string")) return type as string[];
  return [];
}

function know(node: Schema, allowed: string[], label: string): void {
  for (const key of Object.keys(node)) {
    if (allowed.includes(key) || IGNORED.has(key) || key === "$defs") continue;
    throw new Error(`${label} has unsupported keyword ${key}`);
  }
}

function literal(value: Json | undefined, label = "literal"): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  throw new Error(`${label} is not a TypeBox literal`);
}

function indent(text: string, level: number): string {
  const pad = "  ".repeat(level);
  return text.split("\n").map((line) => `${pad}${line}`).join("\n");
}

function main(): void {
  const write = process.argv.includes("--write");
  const check = process.argv.includes("--check") || !write;
  let drifted = false;
  for (const target of rustGatewayContracts) {
    const source = renderRustGatewayModule(
      JSON.parse(readFileSync(join(repoRoot, target.schemaPath), "utf8")) as Schema,
      target.schemaPath,
    );
    const output = join(repoRoot, target.outputPath);
    if (write) {
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, source);
    }
    if (!check) continue;
    const committed = readFileSync(output, "utf8");
    if (committed !== source) {
      drifted = true;
      console.error(`${target.outputPath} does not match ${target.schemaPath}`);
    }
  }
  if (drifted) {
    console.error("Regenerate with: bun packages/management-api/scripts/rust-gateway-typebox.ts --write");
    process.exit(1);
  }
}

if (import.meta.main) main();

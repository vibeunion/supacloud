import type { DataCatalogDocument } from "./data-catalog";
import type { OpenApiDocument } from "./openapi-tools";

export type MultiLangTarget = "python" | "go" | "dart";

export interface GenerateMultiLangClientOptions {
  readonly language: MultiLangTarget;
  readonly catalog?: DataCatalogDocument;
  readonly openapi?: OpenApiDocument;
  readonly packageName?: string;
}

export interface GeneratedMultiLangClient {
  readonly language: MultiLangTarget;
  readonly filename: string;
  readonly content: string;
  readonly summary: {
    readonly models: number;
    readonly enums: number;
    readonly endpoints: number;
  };
}

interface EndpointSpec {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly summary: string;
  readonly hasBody: boolean;
  readonly requiresIdempotency: boolean;
  readonly requestDto?: string;
  readonly responseDto?: string;
}

interface DtoFieldSpec {
  readonly name: string;
  readonly typeExpr: string;
  readonly optional: boolean;
  readonly array: boolean;
}

interface DtoSchemaSpec {
  readonly name: string;
  readonly fields: readonly DtoFieldSpec[];
}

function refSchemaName(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const ref = (node as Record<string, unknown>)["$ref"];
  if (typeof ref === "string" && ref.startsWith("#/components/schemas/")) {
    return toPascalCase(ref.slice("#/components/schemas/".length));
  }
  return undefined;
}

function mapOpenApiPropToCatalogType(prop: unknown): { typeName: string; array: boolean } {
  if (!prop || typeof prop !== "object") return { typeName: "Json", array: false };
  const p = prop as Record<string, unknown>;
  const ref = refSchemaName(p);
  if (ref) return { typeName: ref, array: false };
  if (p["type"] === "array") {
    const inner = mapOpenApiPropToCatalogType(p["items"]);
    return { typeName: inner.typeName, array: true };
  }
  switch (p["type"]) {
    case "integer":
      return { typeName: "Int", array: false };
    case "number":
      return { typeName: "Float", array: false };
    case "boolean":
      return { typeName: "Boolean", array: false };
    case "string":
      return { typeName: "String", array: false };
    default:
      return { typeName: "Json", array: false };
  }
}

function extractOpenApiDtos(openapi?: OpenApiDocument): DtoSchemaSpec[] {
  const components = openapi?.["components"] as Record<string, unknown> | undefined;
  const schemas = components?.["schemas"] as Record<string, unknown> | undefined;
  if (!schemas || typeof schemas !== "object") return [];
  const dtos: DtoSchemaSpec[] = [];
  for (const [rawName, schemaVal] of Object.entries(schemas)) {
    if (!schemaVal || typeof schemaVal !== "object") continue;
    const obj = schemaVal as Record<string, unknown>;
    const props = (obj["properties"] as Record<string, unknown> | undefined) ?? {};
    const required = new Set(Array.isArray(obj["required"]) ? obj["required"].map(String) : []);
    const fields: DtoFieldSpec[] = Object.entries(props).map(([propName, propSchema]) => {
      const mapped = mapOpenApiPropToCatalogType(propSchema);
      return {
        name: propName,
        typeExpr: mapped.typeName,
        array: mapped.array,
        optional: !required.has(propName),
      };
    });
    dtos.push({ name: toPascalCase(rawName), fields });
  }
  return dtos;
}

function extractEndpoints(openapi?: OpenApiDocument, dtoNames: ReadonlySet<string> = new Set()): EndpointSpec[] {
  if (!openapi?.paths || typeof openapi.paths !== "object") return [];
  const specs: EndpointSpec[] = [];
  for (const [path, pathItem] of Object.entries(openapi.paths)) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const method of ["get", "post", "put", "patch", "delete"]) {
      const op = (pathItem as Record<string, unknown>)[method];
      if (!op || typeof op !== "object") continue;
      const opObj = op as Record<string, unknown>;
      const rawId = typeof opObj["operationId"] === "string" && opObj["operationId"]
        ? opObj["operationId"]
        : `${method}_${path.replace(/[^A-Za-z0-9]+/g, "_")}`;
      const params = Array.isArray(opObj["parameters"]) ? opObj["parameters"] : [];
      const hasIdempotencyHeader = params.some((p) => {
        if (!p || typeof p !== "object") return false;
        const name = String((p as Record<string, unknown>)["name"] ?? "").toLowerCase();
        return name === "idempotency-key" || name === "x-idempotency-key";
      });
      const reqJsonSchema = ((opObj["requestBody"] as Record<string, unknown> | undefined)?.["content"] as Record<string, unknown> | undefined)?.["application/json"] as Record<string, unknown> | undefined;
      const reqDtoCandidate = refSchemaName(reqJsonSchema?.["schema"]);
      const requestDto = reqDtoCandidate && dtoNames.has(reqDtoCandidate) ? reqDtoCandidate : undefined;

      const responsesObj = (opObj["responses"] as Record<string, unknown> | undefined) ?? {};
      const okResp = (responsesObj["200"] ?? responsesObj["201"]) as Record<string, unknown> | undefined;
      const resJsonSchema = ((okResp?.["content"] as Record<string, unknown> | undefined)?.["application/json"]) as Record<string, unknown> | undefined;
      const resDtoCandidate = refSchemaName(resJsonSchema?.["schema"]);
      const responseDto = resDtoCandidate && dtoNames.has(resDtoCandidate) ? resDtoCandidate : undefined;

      specs.push({
        operationId: rawId,
        method: method.toUpperCase(),
        path,
        summary: typeof opObj["summary"] === "string" ? opObj["summary"] : `${method.toUpperCase()} ${path}`,
        hasBody: Boolean(opObj["requestBody"]) || ["POST", "PUT", "PATCH"].includes(method.toUpperCase()),
        requiresIdempotency: hasIdempotencyHeader || Boolean(opObj["x-supacloud-command"]),
        ...(requestDto !== undefined ? { requestDto } : {}),
        ...(responseDto !== undefined ? { responseDto } : {}),
      });
    }
  }
  return specs;
}

function toSnakeCase(input: string): string {
  return input
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase() || "item";
}

function toPascalCase(input: string): string {
  const parts = input.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (parts.length === 0) return "Item";
  return parts.map((p) => p[0]!.toUpperCase() + p.slice(1)).join("");
}

function toCamelCase(input: string): string {
  const pascal = toPascalCase(input);
  return pascal[0]!.toLowerCase() + pascal.slice(1);
}

function pythonType(typeName: string, array: boolean, optional: boolean, knownTypes: ReadonlySet<string>): string {
  let base = "Any";
  if (knownTypes.has(typeName)) base = toPascalCase(typeName);
  else {
    switch (typeName) {
      case "String":
      case "BigInt":
      case "Decimal":
      case "DateTime":
      case "Bytes":
        base = "str";
        break;
      case "Int":
        base = "int";
        break;
      case "Float":
        base = "float";
        break;
      case "Boolean":
        base = "bool";
        break;
      case "Json":
        base = "dict[str, Any]";
        break;
    }
  }
  const wrapped = array ? `list[${base}]` : base;
  return optional ? `Optional[${wrapped}] = None` : wrapped;
}

function renderPython(
  catalog: DataCatalogDocument | undefined,
  dtos: readonly DtoSchemaSpec[],
  endpoints: readonly EndpointSpec[],
  pkgName: string,
): string {
  const models = catalog?.models.filter((m) => !m.ignored) ?? [];
  const enums = catalog?.enums ?? [];
  const dtoNames = new Set(dtos.map((d) => d.name));
  const knownTypes = new Set([...enums.map((e) => e.name), ...dtos.map((d) => d.name)]);

  const lines: string[] = [
    `# GENERATED BY @supacloud/compiler (${pkgName}). Do not edit manually.`,
    "from __future__ import annotations",
    "",
    "from dataclasses import asdict, dataclass, is_dataclass",
    "from enum import Enum",
    "import json",
    "from typing import Any, Optional",
    "from urllib.parse import urlencode",
    "from urllib.request import Request, urlopen",
    "",
  ];

  for (const en of enums) {
    lines.push(`class ${toPascalCase(en.name)}(str, Enum):`);
    for (const v of en.values) {
      lines.push(`    ${toSnakeCase(v.name).toUpperCase()} = ${JSON.stringify(v.value)}`);
    }
    lines.push("");
  }

  for (const model of models) {
    if (dtoNames.has(toPascalCase(model.name))) continue;
    lines.push("@dataclass(frozen=True)");
    lines.push(`class ${toPascalCase(model.name)}:`);
    const cols = model.fields.filter((f) => !f.ignored && f.kind !== "relation");
    if (cols.length === 0) {
      lines.push("    pass");
    } else {
      const requiredCols = cols.filter((f) => !f.optional);
      const optionalCols = cols.filter((f) => f.optional);
      for (const f of [...requiredCols, ...optionalCols]) {
        lines.push(`    ${toSnakeCase(f.column)}: ${pythonType(f.typeName, f.array, f.optional, knownTypes)}`);
      }
    }
    lines.push("");
  }

  for (const dto of dtos) {
    lines.push("@dataclass(frozen=True)");
    lines.push(`class ${dto.name}:`);
    if (dto.fields.length === 0) {
      lines.push("    pass");
    } else {
      const req = dto.fields.filter((f) => !f.optional);
      const opt = dto.fields.filter((f) => f.optional);
      for (const f of [...req, ...opt]) {
        lines.push(`    ${toSnakeCase(f.name)}: ${pythonType(f.typeExpr, f.array, f.optional, knownTypes)}`);
      }
    }
    lines.push("");
  }

  lines.push("class SupaCloudClient:");
  lines.push("    def __init__(self, base_url: str, api_key: str, access_token: Optional[str] = None) -> None:");
  lines.push("        self.base_url = base_url.rstrip('/')");
  lines.push("        self.api_key = api_key");
  lines.push("        self.access_token = access_token");
  lines.push("");
  lines.push("    def _request(self, method: str, path: str, *, query: Optional[dict[str, str]] = None, body: Any = None, idempotency_key: Optional[str] = None) -> Any:");
  lines.push("        url = f\"{self.base_url}{path}\"");
  lines.push("        if query:");
  lines.push("            url = f\"{url}?{urlencode(query)}\"");
  lines.push("        headers = {'apikey': self.api_key, 'Content-Type': 'application/json'}");
  lines.push("        if self.access_token:");
  lines.push("            headers['Authorization'] = f'Bearer {self.access_token}'");
  lines.push("        if idempotency_key:");
  lines.push("            headers['Idempotency-Key'] = idempotency_key");
  lines.push("        payload = asdict(body) if is_dataclass(body) and not isinstance(body, type) else body");
  lines.push("        data = json.dumps(payload).encode('utf-8') if payload is not None else None");
  lines.push("        req = Request(url, data=data, headers=headers, method=method)");
  lines.push("        with urlopen(req) as resp:");
  lines.push("            raw = resp.read().decode('utf-8')");
  lines.push("            return json.loads(raw) if raw else None");
  lines.push("");

  for (const model of models) {
    const fnSuffix = toSnakeCase(model.table);
    const className = toPascalCase(model.name);
    lines.push(`    def list_${fnSuffix}(self, *, select: str = '*', limit: int = 50) -> list[dict[str, Any]]:`);
    lines.push(`        \"\"\"Query ${model.schema}.${model.table} (${className}) via PostgREST.\"\"\"`);
    lines.push(`        return self._request('GET', '/rest/v1/${model.table}', query={'select': select, 'limit': str(limit)}) or []`);
    lines.push("");
  }

  for (const ep of endpoints) {
    const fnName = toSnakeCase(ep.operationId);
    const bodyType = ep.requestDto ?? "dict[str, Any]";
    const retType = ep.responseDto ?? "Any";
    const args = ["self"];
    if (ep.hasBody) args.push(`body: ${bodyType}`);
    if (ep.requiresIdempotency) args.push("*, idempotency_key: str");
    lines.push(`    def ${fnName}(${args.join(", ")}) -> ${retType}:`);
    lines.push(`        \"\"\"${ep.summary}\"\"\"`);
    lines.push(
      `        raw = self._request(${JSON.stringify(ep.method)}, ${JSON.stringify(ep.path)}${ep.hasBody ? ", body=body" : ""}${ep.requiresIdempotency ? ", idempotency_key=idempotency_key" : ""})`,
    );
    lines.push(ep.responseDto ? `        return ${ep.responseDto}(**raw) if isinstance(raw, dict) else raw` : "        return raw");
    lines.push("");
  }

  return lines.join("\n");
}

function goType(typeName: string, array: boolean, optional: boolean, enumNames: ReadonlySet<string>): string {
  let base = "any";
  if (enumNames.has(typeName)) base = toPascalCase(typeName);
  else {
    switch (typeName) {
      case "String":
      case "BigInt":
      case "Decimal":
      case "DateTime":
      case "Bytes":
        base = "string";
        break;
      case "Int":
        base = "int64";
        break;
      case "Float":
        base = "float64";
        break;
      case "Boolean":
        base = "bool";
        break;
      case "Json":
        base = "map[string]any";
        break;
    }
  }
  if (array) return `[]${base}`;
  return optional && base !== "any" && !base.startsWith("map[") ? `*${base}` : base;
}

function renderGo(
  catalog: DataCatalogDocument | undefined,
  dtos: readonly DtoSchemaSpec[],
  endpoints: readonly EndpointSpec[],
  pkgName: string,
): string {
  const goPkg = toSnakeCase(pkgName).replace(/_/g, "") || "supacloudclient";
  const models = catalog?.models.filter((m) => !m.ignored) ?? [];
  const enums = catalog?.enums ?? [];
  const dtoNames = new Set(dtos.map((d) => d.name));
  const knownTypes = new Set([...enums.map((e) => e.name), ...dtos.map((d) => d.name)]);

  const lines: string[] = [
    `// GENERATED BY @supacloud/compiler. Do not edit manually.`,
    `package ${goPkg}`,
    "",
    "import (",
    '	"bytes"',
    '	"context"',
    '	"encoding/json"',
    '	"fmt"',
    '	"io"',
    '	"net/http"',
    '	"strings"',
    ")",
    "",
  ];

  for (const en of enums) {
    const typeName = toPascalCase(en.name);
    lines.push(`type ${typeName} string`);
    lines.push("const (");
    for (const v of en.values) {
      lines.push(`	${typeName}${toPascalCase(v.name)} ${typeName} = ${JSON.stringify(v.value)}`);
    }
    lines.push(")");
    lines.push("");
  }

  for (const model of models) {
    if (dtoNames.has(toPascalCase(model.name))) continue;
    lines.push(`type ${toPascalCase(model.name)} struct {`);
    for (const f of model.fields.filter((x) => !x.ignored && x.kind !== "relation")) {
      const omit = f.optional ? ",omitempty" : "";
      lines.push(`	${toPascalCase(f.column)} ${goType(f.typeName, f.array, f.optional, knownTypes)} \`json:"${f.column}${omit}"\``);
    }
    lines.push("}");
    lines.push("");
  }

  for (const dto of dtos) {
    lines.push(`type ${dto.name} struct {`);
    for (const f of dto.fields) {
      const omit = f.optional ? ",omitempty" : "";
      lines.push(`	${toPascalCase(f.name)} ${goType(f.typeExpr, f.array, f.optional, knownTypes)} \`json:"${f.name}${omit}"\``);
    }
    lines.push("}");
    lines.push("");
  }

  lines.push("type Client struct {");
  lines.push("	BaseURL     string");
  lines.push("	APIKey      string");
  lines.push("	AccessToken string");
  lines.push("	HTTPClient  *http.Client");
  lines.push("}");
  lines.push("");
  lines.push("func (c *Client) do(ctx context.Context, method, path string, body any, idempotencyKey string, out any) error {");
  lines.push("	var reader io.Reader");
  lines.push("	if body != nil {");
  lines.push("		buf, err := json.Marshal(body)");
  lines.push("		if err != nil { return err }");
  lines.push("		reader = bytes.NewReader(buf)");
  lines.push("	}");
  lines.push('	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(c.BaseURL, "/")+path, reader)');
  lines.push("	if err != nil { return err }");
  lines.push('	req.Header.Set("apikey", c.APIKey)');
  lines.push('	req.Header.Set("Content-Type", "application/json")');
  lines.push('	if c.AccessToken != "" { req.Header.Set("Authorization", "Bearer "+c.AccessToken) }');
  lines.push('	if idempotencyKey != "" { req.Header.Set("Idempotency-Key", idempotencyKey) }');
  lines.push("	hc := c.HTTPClient; if hc == nil { hc = http.DefaultClient }");
  lines.push("	resp, err := hc.Do(req)");
  lines.push("	if err != nil { return err }");
  lines.push("	defer resp.Body.Close()");
  lines.push('	if resp.StatusCode >= 400 { return fmt.Errorf("supacloud http %d", resp.StatusCode) }');
  lines.push("	if out == nil { return nil }");
  lines.push("	return json.NewDecoder(resp.Body).Decode(out)");
  lines.push("}");
  lines.push("");

  for (const model of models) {
    const structName = toPascalCase(model.name);
    lines.push(`func (c *Client) List${structName}(ctx context.Context) ([]${structName}, error) {`);
    lines.push(`	var out []${structName}`);
    lines.push(`	err := c.do(ctx, http.MethodGet, "/rest/v1/${model.table}?select=*&limit=50", nil, "", &out)`);
    lines.push("	return out, err");
    lines.push("}");
    lines.push("");
  }

  for (const ep of endpoints) {
    const fnName = toPascalCase(ep.operationId);
    const reqTy = ep.requestDto ?? "any";
    const resTy = ep.responseDto ?? "map[string]any";
    const params = ["ctx context.Context"];
    if (ep.hasBody) params.push(`body ${reqTy}`);
    if (ep.requiresIdempotency) params.push("idempotencyKey string");
    lines.push(`func (c *Client) ${fnName}(${params.join(", ")}) (${resTy}, error) {`);
    lines.push(`	var out ${resTy}`);
    lines.push(`	err := c.do(ctx, ${JSON.stringify(ep.method)}, ${JSON.stringify(ep.path)}, ${ep.hasBody ? "body" : "nil"}, ${ep.requiresIdempotency ? "idempotencyKey" : '""'}, &out)`);
    lines.push("	return out, err");
    lines.push("}");
    lines.push("");
  }

  return lines.join("\n");
}

function dartType(typeName: string, array: boolean, optional: boolean, enumNames: ReadonlySet<string>): string {
  let base = "dynamic";
  if (enumNames.has(typeName)) base = "String";
  else {
    switch (typeName) {
      case "String":
      case "BigInt":
      case "Decimal":
      case "DateTime":
      case "Bytes":
        base = "String";
        break;
      case "Int":
        base = "int";
        break;
      case "Float":
        base = "double";
        break;
      case "Boolean":
        base = "bool";
        break;
      case "Json":
        base = "Map<String, dynamic>";
        break;
    }
  }
  const wrapped = array ? `List<${base}>` : base;
  return optional && wrapped !== "dynamic" ? `${wrapped}?` : wrapped;
}

function renderDart(
  catalog: DataCatalogDocument | undefined,
  dtos: readonly DtoSchemaSpec[],
  endpoints: readonly EndpointSpec[],
  pkgName: string,
): string {
  const models = catalog?.models.filter((m) => !m.ignored) ?? [];
  const enums = catalog?.enums ?? [];
  const enumNames = new Set(enums.map((e) => e.name));
  const dtoNames = new Set(dtos.map((d) => d.name));

  const lines: string[] = [
    `// GENERATED BY @supacloud/compiler (${pkgName}). Do not edit manually.`,
    "import 'dart:convert';",
    "",
  ];

  for (const en of enums) {
    lines.push(`abstract final class ${toPascalCase(en.name)} {`);
    for (const v of en.values) {
      lines.push(`  static const String ${toCamelCase(v.name)} = ${JSON.stringify(v.value)};`);
    }
    lines.push("}");
    lines.push("");
  }

  for (const model of models) {
    if (dtoNames.has(toPascalCase(model.name))) continue;
    const className = toPascalCase(model.name);
    const cols = model.fields.filter((f) => !f.ignored && f.kind !== "relation");
    lines.push(`class ${className} {`);
    for (const f of cols) {
      lines.push(`  final ${dartType(f.typeName, f.array, f.optional, enumNames)} ${toCamelCase(f.column)};`);
    }
    if (cols.length > 0) {
      lines.push("");
      lines.push(`  const ${className}({`);
      for (const f of cols) {
        lines.push(`    ${f.optional ? "" : "required "}this.${toCamelCase(f.column)},`);
      }
      lines.push("  });");
      lines.push("");
      lines.push(`  factory ${className}.fromJson(Map<String, dynamic> json) => ${className}(`);
      for (const f of cols) {
        const dt = dartType(f.typeName, f.array, f.optional, enumNames);
        const prop = toCamelCase(f.column);
        if (f.array) {
          lines.push(`    ${prop}: (json[${JSON.stringify(f.column)}] as List<dynamic>? ?? const []).cast(),`);
        } else {
          lines.push(`    ${prop}: json[${JSON.stringify(f.column)}] as ${dt},`);
        }
      }
      lines.push("  );");
      lines.push("");
      lines.push("  Map<String, dynamic> toJson() => {");
      for (const f of cols) {
        lines.push(`    ${JSON.stringify(f.column)}: ${toCamelCase(f.column)},`);
      }
      lines.push("  };");
    }
    lines.push("}");
    lines.push("");
  }

  for (const dto of dtos) {
    lines.push(`class ${dto.name} {`);
    for (const f of dto.fields) {
      lines.push(`  final ${dartType(f.typeExpr, f.array, f.optional, enumNames)} ${toCamelCase(f.name)};`);
    }
    if (dto.fields.length > 0) {
      lines.push("");
      lines.push(`  const ${dto.name}({`);
      for (const f of dto.fields) {
        lines.push(`    ${f.optional ? "" : "required "}this.${toCamelCase(f.name)},`);
      }
      lines.push("  });");
      lines.push("");
      lines.push(`  factory ${dto.name}.fromJson(Map<String, dynamic> json) => ${dto.name}(`);
      for (const f of dto.fields) {
        const dt = dartType(f.typeExpr, f.array, f.optional, enumNames);
        lines.push(`    ${toCamelCase(f.name)}: json[${JSON.stringify(f.name)}] as ${dt},`);
      }
      lines.push("  );");
      lines.push("");
      lines.push("  Map<String, dynamic> toJson() => {");
      for (const f of dto.fields) {
        lines.push(`    ${JSON.stringify(f.name)}: ${toCamelCase(f.name)},`);
      }
      lines.push("  };");
    }
    lines.push("}");
    lines.push("");
  }

  lines.push("typedef SupaCloudHttpTransport = Future<String> Function(String method, Uri uri, Map<String, String> headers, String? body);");
  lines.push("");
  lines.push("class SupaCloudClient {");
  lines.push("  final String baseUrl;");
  lines.push("  final String apiKey;");
  lines.push("  final String? accessToken;");
  lines.push("  final SupaCloudHttpTransport transport;");
  lines.push("");
  lines.push("  const SupaCloudClient({required this.baseUrl, required this.apiKey, required this.transport, this.accessToken});");
  lines.push("");
  lines.push("  Future<dynamic> _request(String method, String path, {Map<String, dynamic>? body, String? idempotencyKey}) async {");
  lines.push("    final headers = <String, String>{'apikey': apiKey, 'Content-Type': 'application/json'};");
  lines.push("    if (accessToken != null && accessToken!.isNotEmpty) headers['Authorization'] = 'Bearer $accessToken';");
  lines.push("    if (idempotencyKey != null && idempotencyKey.isNotEmpty) headers['Idempotency-Key'] = idempotencyKey;");
  lines.push("    final raw = await transport(method, Uri.parse('$baseUrl$path'), headers, body == null ? null : jsonEncode(body));");
  lines.push("    return raw.isEmpty ? null : jsonDecode(raw);");
  lines.push("  }");
  lines.push("");

  for (const model of models) {
    const className = toPascalCase(model.name);
    lines.push(`  Future<List<${className}>> list${className}() async {`);
    lines.push(`    final data = await _request('GET', '/rest/v1/${model.table}?select=*&limit=50') as List<dynamic>;`);
    lines.push(`    return data.map((row) => ${className}.fromJson(row as Map<String, dynamic>)).toList();`);
    lines.push("  }");
    lines.push("");
  }

  for (const ep of endpoints) {
    const fnName = toCamelCase(ep.operationId);
    const params: string[] = [];
    if (ep.hasBody) {
      params.push(`required ${ep.requestDto ?? "Map<String, dynamic>"} body`);
    }
    if (ep.requiresIdempotency) params.push("required String idempotencyKey");
    const sig = params.length > 0 ? `{${params.join(", ")}}` : "";
    const bodyArg = ep.hasBody ? (ep.requestDto ? ", body: body.toJson()" : ", body: body") : "";
    if (ep.responseDto) {
      lines.push(`  Future<${ep.responseDto}> ${fnName}(${sig}) async {`);
      lines.push(`    final raw = await _request(${JSON.stringify(ep.method)}, ${JSON.stringify(ep.path)}${bodyArg}${ep.requiresIdempotency ? ", idempotencyKey: idempotencyKey" : ""}) as Map<String, dynamic>;`);
      lines.push(`    return ${ep.responseDto}.fromJson(raw);`);
      lines.push("  }");
    } else {
      lines.push(`  Future<dynamic> ${fnName}(${sig}) => _request(${JSON.stringify(ep.method)}, ${JSON.stringify(ep.path)}${bodyArg}${ep.requiresIdempotency ? ", idempotencyKey: idempotencyKey" : ""});`);
    }
  }

  lines.push("}");
  return lines.join("\n");
}

export function generateMultiLangClient(options: GenerateMultiLangClientOptions): GeneratedMultiLangClient {
  const packageName = options.packageName ?? "supacloud_client";
  const dtos = extractOpenApiDtos(options.openapi);
  const dtoNames = new Set(dtos.map((d) => d.name));
  const endpoints = extractEndpoints(options.openapi, dtoNames);
  const modelsCount = options.catalog?.models.filter((m) => !m.ignored).length ?? 0;
  const enumsCount = options.catalog?.enums.length ?? 0;

  let filename: string;
  let content: string;
  switch (options.language) {
    case "python":
      filename = "supacloud_client.py";
      content = renderPython(options.catalog, dtos, endpoints, packageName);
      break;
    case "go":
      filename = "supacloud_client.go";
      content = renderGo(options.catalog, dtos, endpoints, packageName);
      break;
    case "dart":
      filename = "supacloud_client.dart";
      content = renderDart(options.catalog, dtos, endpoints, packageName);
      break;
  }

  return {
    language: options.language,
    filename,
    content,
    summary: {
      models: modelsCount,
      enums: enumsCount,
      endpoints: endpoints.length,
    },
  };
}

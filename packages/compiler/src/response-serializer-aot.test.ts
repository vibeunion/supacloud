import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import {
  canCompileStaticResponseSerializer,
  compileStaticResponseSerializer,
  renderInlineResponseSerializersBlock,
} from "./response-serializer-aot";
import { expandNonRecursiveJsonRefs } from "./route-schema-aot";
import { scanGeneratedArtifacts } from "./type-safety";

describe("compileStaticResponseSerializer", () => {
  test("serializes typed objects, primitives, formats, arrays, optional fields, unions, and non-recursive $ref in a single pass with zero type-safety diagnostics", async () => {
    const TagSchema = Type.Object(
      {
        code: Type.String({ minLength: 2, maxLength: 16 }),
        weight: Type.Optional(Type.Integer({ minimum: 0 })),
      },
      { $id: "Tag", additionalProperties: false },
    );

    const RawSchema = Type.Object(
      {
        id: Type.String({ format: "uuid" }),
        email: Type.String({ format: "email" }),
        website: Type.String({ format: "uri" }),
        title: Type.String({ minLength: 1, maxLength: 120 }),
        count: Type.Integer({ minimum: 0, maximum: 1000 }),
        ratio: Type.Number({ minimum: 0, maximum: 1 }),
        active: Type.Boolean(),
        role: Type.Union([Type.Literal("admin"), Type.Literal("member")]),
        nullableNote: Type.Union([Type.String(), Type.Null()]),
        tags: Type.Array(Type.Ref("Tag"), { minItems: 1, maxItems: 5 }),
        optionalNote: Type.Optional(Type.String()),
      },
      {
        additionalProperties: false,
        $defs: { Tag: TagSchema },
      },
    );

    const expanded = expandNonRecursiveJsonRefs(RawSchema);
    expect(expanded).toBeDefined();
    if (!expanded) throw new Error("Expected RawSchema $ref expansion to succeed");

    expect(canCompileStaticResponseSerializer(expanded)).toBe(true);

    const compiled = compileStaticResponseSerializer(expanded, {
      exportName: "SerializeOrderSummary",
    });
    expect(compiled.exportName).toBe("SerializeOrderSummary");
    expect(compiled.code).toContain("export function SerializeOrderSummary");

    const inlineBlock = renderInlineResponseSerializersBlock([
      { exportName: "__aotSerialize_OrderSummary", schema: expanded },
    ]);
    expect(inlineBlock).toContain("function __aotSerialize_OrderSummary");

    const tempDir = await mkdtemp(join(tmpdir(), "sc-resp-serializer-aot-"));
    try {
      const modPath = join(tempDir, "serializer.ts");
      await writeFile(modPath, compiled.code, "utf8");

      const safety = await scanGeneratedArtifacts({ "serializer.ts": compiled.code }, true);
      expect(safety).toEqual([]);

      const mod = (await import(pathToFileURL(modPath).href)) as {
        SerializeOrderSummary: (value: unknown) => string | undefined;
      };

      const validPayload = {
        id: "550e8400-e29b-41d4-a716-446655440000",
        email: "user@example.com",
        website: "https://example.com/orders/42",
        title: 'Order "Alpha"\nLine 2\t\u0007',
        count: 42,
        ratio: 0.75,
        active: true,
        role: "admin",
        nullableNote: null,
        tags: [{ code: "AOT" }, { code: "BUN", weight: 5 }],
      };

      const rawJson = mod.SerializeOrderSummary(validPayload);
      expect(rawJson).toBeDefined();
      const parsed: unknown = JSON.parse(rawJson ?? "{}");
      expect(parsed).toEqual(validPayload);

      expect(mod.SerializeOrderSummary({ ...validPayload, email: "not-an-email" })).toBeUndefined();
      expect(mod.SerializeOrderSummary({ ...validPayload, count: 9999 })).toBeUndefined();
      expect(mod.SerializeOrderSummary({ ...validPayload, ratio: Number.NaN })).toBeUndefined();
      expect(mod.SerializeOrderSummary({ ...validPayload, role: "guest" })).toBeUndefined();
      expect(mod.SerializeOrderSummary({ ...validPayload, unexpected: true })).toBeUndefined();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("rejects runtime codec schemas and cyclic recursive $ref cleanly", () => {
    const CodecSchema = Type.Object({
      trimmed: Type.Codec(Type.String())
        .Decode((v) => v.trim())
        .Encode((v) => v),
    });
    expect(canCompileStaticResponseSerializer(CodecSchema)).toBe(false);

    const CyclicNode = {
      $id: "Node",
      type: "object",
      properties: {
        name: { type: "string" },
        next: { $ref: "Node" },
      },
      required: ["name"],
      $defs: {
        Node: {
          type: "object",
          properties: {
            name: { type: "string" },
            next: { $ref: "Node" },
          },
          required: ["name"],
        },
      },
    } as unknown as Parameters<typeof expandNonRecursiveJsonRefs>[0];
    const expanded = expandNonRecursiveJsonRefs(CyclicNode);
    expect(expanded).toBeUndefined();
  });
});

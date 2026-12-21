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

  test("trusted mode emits single-pass O(K) projection skipping redundant bounds/regex/Object.keys checks while guarding NaN and escaping", async () => {
    const TrustedOrderRow = Type.Object(
      {
        id: Type.String({ format: "uuid" }),
        createdDate: Type.String({ format: "date" }),
        code: Type.String({ pattern: "^[A-Z0-9_-]+$", minLength: 3, maxLength: 32 }),
        title: Type.String({ minLength: 1, maxLength: 200 }),
        cents: Type.Integer({ minimum: 0, maximum: 1_000_000 }),
        active: Type.Boolean(),
        memo: Type.Union([Type.String({ maxLength: 100 }), Type.Null()]),
      },
      { additionalProperties: false },
    );

    const strictCompiled = compileStaticResponseSerializer(TrustedOrderRow, {
      exportName: "SerializeOrderStrict",
    });
    const trustedCompiled = compileStaticResponseSerializer(TrustedOrderRow, {
      exportName: "SerializeOrderTrusted",
      trusted: true,
    });

    // Trusted mode must omit Object.keys extra-key scans, hasOwnProperty checks, regex tests, and length/range bounds
    expect(strictCompiled.code).toContain("Object.keys(");
    expect(trustedCompiled.code).not.toContain("Object.keys(");
    expect(trustedCompiled.code).not.toContain("hasOwnProperty");
    expect(trustedCompiled.code).not.toContain(".test(");
    expect(trustedCompiled.code).not.toContain("1000000");

    const inlineTrusted = renderInlineResponseSerializersBlock([
      { exportName: "__aotSerializeTrusted_OrderRow", schema: TrustedOrderRow, trusted: true },
    ]);
    expect(inlineTrusted).toContain("function __aotSerializeTrusted_OrderRow");
    expect(inlineTrusted).not.toContain("Object.keys(");

    const safety = await scanGeneratedArtifacts({ "trusted-serializer.ts": trustedCompiled.code }, true);
    expect(safety).toEqual([]);

    const tempDir = await mkdtemp(join(tmpdir(), "sc-trusted-resp-aot-"));
    try {
      const modPath = join(tempDir, "trusted.ts");
      await writeFile(modPath, trustedCompiled.code, "utf8");
      const mod = (await import(pathToFileURL(modPath).href)) as {
        SerializeOrderTrusted: (value: unknown, normalize?: boolean) => string | undefined;
      };

      const dbRowWithInternalColumns = {
        id: "550e8400-e29b-41d4-a716-446655440000",
        createdDate: "2026-12-21",
        code: "ORD_2026_99",
        title: 'Trusted "Fast" Row\nLine 2',
        cents: 12800,
        active: true,
        memo: null,
        _internal_tenant_seq: 9912,
        _rls_owner_uid: "usr_secret",
      };

      // Even with normalize=false, trusted projection strips undeclared DB columns in O(K)
      const json = mod.SerializeOrderTrusted(dbRowWithInternalColumns, false);
      expect(json).toBeDefined();
      expect(JSON.parse(json ?? "{}")).toEqual({
        id: "550e8400-e29b-41d4-a716-446655440000",
        createdDate: "2026-12-21",
        code: "ORD_2026_99",
        title: 'Trusted "Fast" Row\nLine 2',
        cents: 12800,
        active: true,
        memo: null,
      });

      const withMemoJson = mod.SerializeOrderTrusted({
        ...dbRowWithInternalColumns,
        memo: 'Note "A"',
      });
      expect(JSON.parse(withMemoJson ?? "{}")).toMatchObject({ memo: 'Note "A"' });

      // Still guards non-finite numbers and missing required fields
      expect(mod.SerializeOrderTrusted({ ...dbRowWithInternalColumns, cents: Number.NaN })).toBeUndefined();
      expect(mod.SerializeOrderTrusted({ ...dbRowWithInternalColumns, cents: Number.POSITIVE_INFINITY })).toBeUndefined();
      expect(mod.SerializeOrderTrusted({ ...dbRowWithInternalColumns, title: undefined })).toBeUndefined();
      expect(mod.SerializeOrderTrusted(null)).toBeUndefined();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

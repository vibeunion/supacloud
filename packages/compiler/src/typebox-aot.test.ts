import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { scanGeneratedArtifacts } from "./type-safety";
import {
  TypeBoxAotUnsupportedExternalError,
  compilePrecompiledTypeBoxValidator,
  compileTypeBoxStaticValidator,
  createPrecompiledTypeBoxCheck,
  renderInlineTypeBoxValidatorsBlock,
  renderTypeBoxValidatorsModule,
} from "./typebox-aot";

const OrderItemSchema = Type.Object({
  sku: Type.String({ minLength: 2, maxLength: 32, pattern: "^[A-Z0-9-]+$" }),
  quantity: Type.Integer({ minimum: 1, maximum: 100 }),
  unitPrice: Type.Number({ minimum: 0 }),
}, { additionalProperties: false });

const OrderPayloadSchema = Type.Object({
  orderId: Type.String({ format: "uuid" }),
  customerEmail: Type.String({ format: "email" }),
  items: Type.Array(OrderItemSchema, { minItems: 1, maxItems: 20 }),
  tags: Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true }),
  metadata: Type.Record(
    Type.String({ minLength: 1 }),
    Type.Union([Type.String(), Type.Number(), Type.Boolean()]),
  ),
  coordinates: Type.Tuple([Type.Number(), Type.Integer({ minimum: 0, multipleOf: 2 })]),
  expedited: Type.Optional(Type.Boolean()),
  length: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });

const validOrder = {
  orderId: "550e8400-e29b-41d4-a716-446655440000",
  customerEmail: "ops@example.com",
  items: [{ sku: "SC-NODE-01", quantity: 3, unitPrice: 19.5 }],
  tags: ["priority", "apac"],
  metadata: { region: "ap-northeast-1", tier: 2, active: true },
  coordinates: [35.6762, 4] as [number, number],
  expedited: true,
  length: 12,
};

describe("TypeBox precompiled & static AOT validators", () => {
  test("compilePrecompiledTypeBoxValidator accelerates fixed schemas and matches Value.Check", () => {
    const precompiled = compilePrecompiledTypeBoxValidator(OrderPayloadSchema);
    expect(precompiled.isAccelerated).toBe(true);
    expect(precompiled.check(validOrder)).toBe(true);
    expect(precompiled.check({ ...validOrder, orderId: "not-a-uuid" })).toBe(false);
    expect(precompiled.check({ ...validOrder, tags: ["dup", "dup"] })).toBe(false);

    const checkOnly = createPrecompiledTypeBoxCheck(OrderPayloadSchema);
    expect(checkOnly(validOrder)).toBe(true);
    expect(checkOnly({ ...validOrder, extraField: 1 })).toBe(false);
  });

  test("createPrecompiledTypeBoxCheck degrades cleanly under --disallow-code-generation-from-strings", () => {
    const script = [
      `import { Type } from "typebox";`,
      `import { compilePrecompiledTypeBoxValidator } from ${JSON.stringify(resolve(import.meta.dir, "typebox-aot.ts"))};`,
      `const schema = Type.Object({ id: Type.String({ format: "uuid" }), count: Type.Integer({ minimum: 1 }) }, { additionalProperties: false });`,
      `const validator = compilePrecompiledTypeBoxValidator(schema);`,
      `if (validator.isAccelerated !== false) throw new Error("expected non-eval dynamic fallback");`,
      `if (!validator.check({ id: "550e8400-e29b-41d4-a716-446655440000", count: 2 })) throw new Error("valid failed");`,
      `if (validator.check({ id: "bad", count: 0 })) throw new Error("invalid passed");`,
      `console.log("fallback-ok");`,
    ].join("\n");

    const run = spawnSync(
      process.execPath,
      ["--disallow-code-generation-from-strings", "-e", script],
      { cwd: resolve(import.meta.dir, ".."), encoding: "utf8" },
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim()).toBe("fallback-ok");
  });

  test("compileTypeBoxStaticValidator emits strictly typed TS free of any, @ts-ignore, and eval", async () => {
    const compiled = compileTypeBoxStaticValidator(OrderPayloadSchema, {
      exportName: "checkOrderPayload",
      typeImport: { symbol: "OrderPayload", from: "./types" },
    });

    expect(compiled.usesFormat).toBe(true);
    expect(compiled.usesGuard).toBe(true);
    expect(compiled.usesHashing).toBe(true);
    expect(compiled.code).not.toContain("@ts-ignore");
    expect(compiled.code).not.toContain("@ts-expect-error");
    expect(compiled.code).not.toContain("@ts-nocheck");
    expect(compiled.code).not.toContain("new Function");
    expect(compiled.code).not.toContain("SetExternal");
    expect(compiled.code).toContain("export function checkOrderPayload(value: unknown): value is OrderPayload");

    const safetyDiagnostics = await scanGeneratedArtifacts({ "validators.aot.ts": compiled.code }, true);
    expect(safetyDiagnostics).toEqual([]);

    // Verify full strict TypeScript compilation including noPropertyAccessFromIndexSignature & noUncheckedIndexedAccess.
    const dir = mkdtempSync(join(tmpdir(), "supacloud-tb-aot-ts-"));
    try {
      symlinkSync(resolve(import.meta.dir, "../node_modules"), join(dir, "node_modules"));
      writeFileSync(
        join(dir, "types.ts"),
        "export interface OrderPayload { readonly orderId: string; }\n",
      );
      writeFileSync(join(dir, "validators.aot.ts"), compiled.code);
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
          strict: true,
          noImplicitAny: true,
          noUncheckedIndexedAccess: true,
          noPropertyAccessFromIndexSignature: true,
          exactOptionalPropertyTypes: true,
          noEmit: true,
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
        },
        include: ["types.ts", "validators.aot.ts"],
      }, null, 2));

      const tscBin = resolve(import.meta.dir, "../node_modules/.bin/tsc");
      const tc = spawnSync(tscBin, ["-p", join(dir, "tsconfig.json")], { encoding: "utf8" });
      expect(tc.status, `${tc.stdout}\n${tc.stderr}`).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("renderTypeBoxValidatorsModule bundles multiple schemas and matches Value.Check across edge cases", async () => {
    const QuerySchema = Type.Object({
      page: Type.Integer({ minimum: 1 }),
      filter: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("closed")])),
    }, { unevaluatedProperties: false });

    const code = renderTypeBoxValidatorsModule(
      [
        { exportName: "checkOrder", schema: OrderPayloadSchema },
        { exportName: "checkQuery", schema: QuerySchema },
      ],
      { registryExportName: "STATIC_VALIDATORS" },
    );

    const diagnostics = await scanGeneratedArtifacts({ "validators.ts": code }, true);
    expect(diagnostics).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), "supacloud-tb-aot-exec-"));
    try {
      symlinkSync(resolve(import.meta.dir, "../node_modules"), join(dir, "node_modules"));
      const modulePath = join(dir, "validators.ts");
      writeFileSync(modulePath, code);

      const mod = await import(pathToFileURL(modulePath).href) as {
        checkOrder: (value: unknown) => boolean;
        checkQuery: (value: unknown) => boolean;
        STATIC_VALIDATORS: Readonly<Record<string, (value: unknown) => boolean>>;
      };

      const samples: unknown[] = [
        validOrder,
        { ...validOrder, expedited: undefined },
        { ...validOrder, orderId: "invalid-uuid" },
        { ...validOrder, customerEmail: "invalid-email" },
        { ...validOrder, items: [] },
        { ...validOrder, items: [{ sku: "lowercase", quantity: 1, unitPrice: 1 }] },
        { ...validOrder, tags: ["same", "same"] },
        { ...validOrder, coordinates: [1, 3] },
        { ...validOrder, extra: "rejected" },
        null,
        "primitive",
        [],
      ];
      for (const sample of samples) {
        expect(mod.checkOrder(sample)).toBe(Value.Check(OrderPayloadSchema, sample));
        expect(mod.STATIC_VALIDATORS["checkOrder"]?.(sample)).toBe(Value.Check(OrderPayloadSchema, sample));
      }

      expect(mod.checkQuery({ page: 1, filter: "open" })).toBe(true);
      expect(mod.checkQuery({ page: 1, filter: "open", undeclared: true })).toBe(false);
      expect(mod.checkQuery({ page: 0 })).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("renderTypeBoxValidatorsModule preserves non-identifier keys, check_N names, contains callbacks, and numeric-looking literals under strict TS", async () => {
    const TrickySchema = Type.Object({
      "foo-bar": Type.Object({
        id: Type.Integer({ minimum: 0 }),
        "child-a": Type.String(),
      }),
      "check_0": Type.String(),
      items: Type.Array(Type.Union([Type.String(), Type.Number()]), {
        contains: Type.String(),
        minContains: 1,
      }),
      label: Type.Literal("value >= 1"),
    }, { additionalProperties: false });

    const code = renderTypeBoxValidatorsModule([
      { exportName: "checkTricky", schema: TrickySchema },
    ]);
    expect(code).toContain('"check_0"');
    expect(code).not.toContain('"v0_check_0"');
    expect(code).not.toContain("isNumericGe(value, 1)");

    const diagnostics = await scanGeneratedArtifacts({ "validators.ts": code }, true);
    expect(diagnostics).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), "supacloud-tb-aot-tricky-"));
    try {
      symlinkSync(resolve(import.meta.dir, "../node_modules"), join(dir, "node_modules"));
      writeFileSync(join(dir, "validators.ts"), code);
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
          strict: true,
          noImplicitAny: true,
          noUncheckedIndexedAccess: true,
          noPropertyAccessFromIndexSignature: true,
          exactOptionalPropertyTypes: true,
          noEmit: true,
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
        },
        include: ["validators.ts"],
      }, null, 2));

      const tscBin = resolve(import.meta.dir, "../node_modules/.bin/tsc");
      const tc = spawnSync(tscBin, ["-p", join(dir, "tsconfig.json")], { encoding: "utf8" });
      expect(tc.status, `${tc.stdout}\n${tc.stderr}`).toBe(0);

      const mod = await import(pathToFileURL(join(dir, "validators.ts")).href) as {
        checkTricky: (value: unknown) => boolean;
      };
      const samples: unknown[] = [
        { "foo-bar": { id: 0, "child-a": "ok" }, "check_0": "x", items: ["a", 1], label: "value >= 1" },
        { "foo-bar": { id: 1, "child-a": "ok" }, "check_0": "x", items: [1, 2], label: "value >= 1" },
        { "foo-bar": { id: -1, "child-a": "ok" }, "check_0": "x", items: ["a"], label: "value >= 1" },
        { "foo-bar": { id: 1, "child-a": "ok" }, "check_0": "x", items: ["a"], label: "value < 1" },
        { "foo-bar": { id: 1, "child-a": "ok" }, "v0_check_0": "x", items: ["a"], label: "value >= 1" },
        null,
      ];
      for (const sample of samples) {
        expect(mod.checkTricky(sample)).toBe(Value.Check(TrickySchema, sample));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("compileTypeBoxStaticValidator fails closed on runtime closure refinements", () => {
    const Refined = Type.Refine(
      Type.String(),
      (value) => value.startsWith("sc_"),
    );
    expect(() => compileTypeBoxStaticValidator(Refined)).toThrow(TypeBoxAotUnsupportedExternalError);
  });

  test("generated static validator compiles and executes natively under bun build --compile --aot --trim", () => {
    const compiled = compileTypeBoxStaticValidator(OrderPayloadSchema, {
      exportName: "checkOrderPayload",
    });
    const dir = mkdtempSync(join(tmpdir(), "supacloud-tb-bun-aot-"));
    try {
      symlinkSync(resolve(import.meta.dir, "../node_modules"), join(dir, "node_modules"));
      writeFileSync(join(dir, "validator.ts"), compiled.code);
      writeFileSync(
        join(dir, "main.ts"),
        [
          `import { checkOrderPayload } from "./validator";`,
          `const valid = ${JSON.stringify(validOrder)};`,
          `const invalid = { ...valid, coordinates: [1, 3] };`,
          `if (!checkOrderPayload(valid)) { console.error("valid rejected"); process.exit(1); }`,
          `if (checkOrderPayload(invalid)) { console.error("invalid accepted"); process.exit(1); }`,
          `console.log("aot-static-validator-ok");`,
        ].join("\n"),
      );
      const binary = join(dir, "validator-aot-bin");
      const build = spawnSync(
        process.execPath,
        ["build", join(dir, "main.ts"), "--compile", "--aot", "--trim", "--outfile", binary],
        { cwd: dir, encoding: "utf8" },
      );
      expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);

      const isolated = mkdtempSync(join(tmpdir(), "supacloud-tb-bun-aot-run-"));
      try {
        const run = spawnSync(binary, [], { cwd: isolated, encoding: "utf8" });
        expect(run.status, run.stderr).toBe(0);
        expect(run.stdout.trim()).toBe("aot-static-validator-ok");
      } finally {
        rmSync(isolated, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("selfContained mode and renderInlineTypeBoxValidatorsBlock emit zero external imports and typecheck with types: []", async () => {
    const FormatHeavySchema = Type.Object({
      id: Type.String({ format: "uuid" }),
      email: Type.String({ format: "email" }),
      createdAt: Type.String({ format: "date-time" }),
      ip: Type.String({ format: "ipv4" }),
      tags: Type.Array(Type.String({ minLength: 1 }), { uniqueItems: true }),
      evenCount: Type.Integer({ minimum: 2, multipleOf: 2 }),
    }, { additionalProperties: false });

    const inlineBlock = renderInlineTypeBoxValidatorsBlock([
      { exportName: "__aotValidate_FormatHeavy", schema: FormatHeavySchema },
    ]);
    const selfContainedModule = renderTypeBoxValidatorsModule(
      [{ exportName: "validateFormatHeavy", schema: FormatHeavySchema }],
      { registryExportName: "ROUTE_VALIDATORS", selfContained: true },
    );

    expect(inlineBlock).not.toContain('from "typebox');
    expect(selfContainedModule).not.toContain('from "typebox');
    expect(inlineBlock).toContain("aotFormatIsUuid");
    expect(inlineBlock).toContain("aotHashValue");
    expect(inlineBlock).toContain("aotIsMultipleOf");

    const diagnostics = await scanGeneratedArtifacts({
      "inline.ts": inlineBlock,
      "validators.ts": selfContainedModule,
    }, true);
    expect(diagnostics).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), "supacloud-tb-self-contained-"));
    try {
      writeFileSync(join(dir, "validators.ts"), selfContainedModule);
      writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
          strict: true,
          noImplicitAny: true,
          noUncheckedIndexedAccess: true,
          noPropertyAccessFromIndexSignature: true,
          exactOptionalPropertyTypes: true,
          types: [],
          lib: ["ES2023", "DOM"],
          noEmit: true,
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
        },
        include: ["validators.ts"],
      }, null, 2));
      const tscBin = resolve(import.meta.dir, "../node_modules/.bin/tsc");
      const tc = spawnSync(tscBin, ["-p", join(dir, "tsconfig.json")], { encoding: "utf8" });
      expect(tc.status, `${tc.stdout}\n${tc.stderr}`).toBe(0);

      const mod = await import(pathToFileURL(join(dir, "validators.ts")).href) as {
        validateFormatHeavy: (v: unknown) => boolean;
      };
      const validSample = {
        id: "550e8400-e29b-41d4-a716-446655440000",
        email: "ops@example.com",
        createdAt: "2026-12-19T12:00:00Z",
        ip: "192.168.1.10",
        tags: ["aot", "bun"],
        evenCount: 4,
      };
      const invalidSamples: unknown[] = [
        { ...validSample, id: "not-uuid" },
        { ...validSample, email: "bad-email" },
        { ...validSample, createdAt: "2026-02-30T99:00:00Z" },
        { ...validSample, ip: "999.1.1.1" },
        { ...validSample, tags: ["dup", "dup"] },
        { ...validSample, evenCount: 3 },
      ];
      expect(mod.validateFormatHeavy(validSample)).toBe(Value.Check(FormatHeavySchema, validSample));
      for (const sample of invalidSamples) {
        expect(mod.validateFormatHeavy(sample)).toBe(Value.Check(FormatHeavySchema, sample));
        expect(mod.validateFormatHeavy(sample)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("elides redundant 'in' lookups on non-undefined required fields while preserving 'in' when undefined is allowed", async () => {
    const EchoBodySchema = Type.Object({
      value: Type.Number(),
      label: Type.String(),
    });
    const RequiredUndefinedUnionSchema = Type.Object({
      maybeUndef: Type.Union([Type.String(), Type.Undefined()]),
    });

    const inlineCode = renderInlineTypeBoxValidatorsBlock([
      { exportName: "checkEchoBody", schema: EchoBodySchema },
      { exportName: "checkRequiredUndef", schema: RequiredUndefinedUnionSchema },
    ]);

    expect(inlineCode).not.toContain('"value" in value');
    expect(inlineCode).not.toContain('"label" in value');
    expect(inlineCode).toContain('"maybeUndef" in value');

    const dir = mkdtempSync(join(tmpdir(), "supacloud-tb-in-elision-"));
    try {
      const modulePath = join(dir, "validators.ts");
      writeFileSync(modulePath, `${inlineCode}\nexport { checkEchoBody, checkRequiredUndef };\n`);
      const mod = await import(pathToFileURL(modulePath).href) as {
        checkEchoBody: (v: unknown) => boolean;
        checkRequiredUndef: (v: unknown) => boolean;
      };

      expect(mod.checkEchoBody({ value: 42, label: "ok" })).toBe(true);
      expect(mod.checkEchoBody({ value: 0, label: "" })).toBe(true);
      expect(mod.checkEchoBody({ label: "missing-value" })).toBe(false);
      expect(mod.checkEchoBody({ value: undefined, label: "undef" })).toBe(false);

      expect(mod.checkRequiredUndef({})).toBe(Value.Check(RequiredUndefinedUnionSchema, {}));
      expect(mod.checkRequiredUndef({})).toBe(false);
      expect(mod.checkRequiredUndef({ maybeUndef: undefined })).toBe(
        Value.Check(RequiredUndefinedUnionSchema, { maybeUndef: undefined }),
      );
      expect(mod.checkRequiredUndef({ maybeUndef: undefined })).toBe(true);
      expect(mod.checkRequiredUndef({ maybeUndef: "hello" })).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

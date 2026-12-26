import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compileProject } from "./compile";
import { defineSupacloudConfig } from "./config";

async function makeTempProject(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "supacloud-aot-compat-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  return root;
}

const RUNTIME_STUB = `
export function Module(_meta: unknown): ClassDecorator { return () => {}; }
export function Controller(_prefix?: string): ClassDecorator { return () => {}; }
export function Get(_path?: string, _meta?: unknown): MethodDecorator { return () => {}; }
export const Type = {
  Object: (props: Record<string, unknown>) => ({ type: "object", properties: props }),
  Boolean: () => ({ type: "boolean" }),
};
`;

const BASE_MODULE = (extraImport = "", moduleMetaExtra = "") => `
import { Controller, Get, Module, Type } from "./runtime";
${extraImport}

const OkSchema = Type.Object({ ok: Type.Boolean() });
export { OkSchema };

@Controller("/items")
export class ItemsController {
  @Get("/", { responses: { 200: OkSchema }, effect: false })
  async list() {
    return { ok: true };
  }
}

@Module({
  name: "items",
  controllers: [ItemsController],
  ${moduleMetaExtra}
})
export class ItemsModule {}
`;

describe("SC4108 third-party AOT dependency compatibility gate", () => {
  test("aotProfile strict flags known incompatible value imports as SC4108 error", async () => {
    const root = await makeTempProject({
      "src/runtime.ts": RUNTIME_STUB,
      "src/app.module.ts": BASE_MODULE(
        [
          'import "reflect-metadata";',
          'import Ajv from "ajv";',
          'import { Elysia } from "elysia";',
          'import vm from "node:vm";',
          "void Ajv; void Elysia; void vm;",
        ].join("\n"),
      ),
    });
    try {
      const result = await compileProject({
        rootDir: join(root, "src"),
        outDir: join(root, "generated"),
        aotProfile: "strict",
        strict: false,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
      });
      const sc4108 = result.diagnostics.filter((d) => d.errorCode === "SC4108");
      expect(sc4108.length).toBeGreaterThanOrEqual(4);
      expect(sc4108.every((d) => d.severity === "error")).toBe(true);
      const msgs = sc4108.map((d) => d.message).join("\n");
      expect(msgs).toContain("reflect-metadata");
      expect(msgs).toContain("ajv");
      expect(msgs).toContain("elysia");
      expect(msgs).toContain("node:vm");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("ignores pure type-only imports from incompatible packages", async () => {
    const root = await makeTempProject({
      "src/runtime.ts": RUNTIME_STUB,
      "src/app.module.ts": BASE_MODULE(
        [
          'import type { Elysia } from "elysia";',
          'import { type Ajv } from "ajv";',
          "export type _Refs = [Elysia, Ajv];",
        ].join("\n"),
      ),
    });
    try {
      const result = await compileProject({
        rootDir: join(root, "src"),
        outDir: join(root, "generated"),
        aotProfile: "strict",
        strict: false,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
      });
      expect(result.diagnostics.filter((d) => d.errorCode === "SC4108")).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("requireExplicitCompat accepts aot .aot.ts exports, aotCompatible true, and allowlist while rejecting unverified and false", async () => {
    const root = await makeTempProject({
      "src/runtime.ts": RUNTIME_STUB,
      "node_modules/pkg-aot-export/package.json": JSON.stringify({
        name: "pkg-aot-export",
        exports: { ".": { aot: "./src/index.aot.ts", import: "./dist/index.js" } },
      }),
      "node_modules/pkg-declared-ok/package.json": JSON.stringify({
        name: "pkg-declared-ok",
        supacloud: { aotCompatible: true },
      }),
      "node_modules/pkg-declared-bad/package.json": JSON.stringify({
        name: "pkg-declared-bad",
        aotCompatible: false,
      }),
      "node_modules/pkg-unverified/package.json": JSON.stringify({
        name: "pkg-unverified",
        main: "./index.js",
      }),
      "node_modules/pkg-allowed/package.json": JSON.stringify({
        name: "pkg-allowed",
        main: "./index.js",
      }),
      "src/app.module.ts": BASE_MODULE(
        [
          'import { a } from "pkg-aot-export";',
          'import { b } from "pkg-declared-ok";',
          'import { c } from "pkg-declared-bad";',
          'import { d } from "pkg-unverified";',
          'import { e } from "pkg-allowed";',
          "void a; void b; void c; void d; void e;",
        ].join("\n"),
      ),
    });
    try {
      const result = await compileProject({
        rootDir: join(root, "src"),
        outDir: join(root, "generated"),
        aotProfile: "strict",
        strict: false,
        aotDependencies: {
          requireExplicitCompat: true,
          allow: ["pkg-allowed"],
        },
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
      });
      const sc4108 = result.diagnostics.filter((d) => d.errorCode === "SC4108");
      const flagged = sc4108.map((d) => d.message).join("\n");
      expect(sc4108).toHaveLength(2);
      expect(flagged).toContain("pkg-declared-bad");
      expect(flagged).toContain("pkg-unverified");
      expect(flagged).not.toContain("pkg-aot-export");
      expect(flagged).not.toContain("pkg-declared-ok");
      expect(flagged).not.toContain("pkg-allowed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("balanced profile emits SC4108 warning and supports scoped suppressDiagnostics", async () => {
    const warnRoot = await makeTempProject({
      "src/runtime.ts": RUNTIME_STUB,
      "src/app.module.ts": BASE_MODULE('import Ajv from "ajv";\nvoid Ajv;'),
    });
    const suppRoot = await makeTempProject({
      "src/runtime.ts": RUNTIME_STUB,
      "src/app.module.ts": BASE_MODULE(
        'import Ajv from "ajv";\nvoid Ajv;',
        'suppressDiagnostics: [{ code: "SC4108", reason: "Transitional schema validator migration ticket-123" }],',
      ),
    });
    try {
      const warned = await compileProject({
        rootDir: join(warnRoot, "src"),
        outDir: join(warnRoot, "generated"),
        aotProfile: "compatible",
        strict: false,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
      });
      const sc4108Warn = warned.diagnostics.filter((d) => d.errorCode === "SC4108");
      expect(sc4108Warn).toHaveLength(1);
      expect(sc4108Warn[0]?.severity).toBe("warn");

      const suppressed = await compileProject({
        rootDir: join(suppRoot, "src"),
        outDir: join(suppRoot, "generated"),
        aotProfile: "strict",
        strict: false,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
      });
      expect(suppressed.diagnostics.filter((d) => d.errorCode === "SC4108")).toHaveLength(0);
    } finally {
      await rm(warnRoot, { recursive: true, force: true });
      await rm(suppRoot, { recursive: true, force: true });
    }
  });

  test("defineSupacloudConfig validates aotDependencies shape", () => {
    expect(() =>
      defineSupacloudConfig({
        aotDependencies: {
          requireExplicitCompat: true,
          allow: ["jose"],
          forbid: ["lodash"],
        },
      }),
    ).not.toThrow();

    expect(() =>
      defineSupacloudConfig({
        aotDependencies: { requireExplicitCompat: "yes" as unknown as boolean },
      }),
    ).toThrow();
    expect(() =>
      defineSupacloudConfig({
        aotDependencies: { allow: [""] },
      }),
    ).toThrow();
    expect(() =>
      defineSupacloudConfig({
        aotDependencies: { unknownKey: true } as unknown as { allow?: string[] },
      }),
    ).toThrow();
  });

  test("publishAot: true enforces SC4108 errors while publishAot: false warns and accepts @supabase/supabase-js", async () => {
    const root = await makeTempProject({
      "src/runtime.ts": RUNTIME_STUB,
      "node_modules/@supabase/supabase-js/package.json": JSON.stringify({
        name: "@supabase/supabase-js",
        main: "./index.js",
      }),
      "src/app.module.ts": BASE_MODULE(
        [
          'import { createClient } from "@supabase/supabase-js";',
          'import Ajv from "ajv";',
          'import "reflect-metadata";',
          "void createClient; void Ajv;",
        ].join("\n"),
      ),
    });
    try {
      const compat = await compileProject({
        rootDir: join(root, "src"),
        outDir: join(root, "generated-compat"),
        publishAot: false,
        aotDependencies: { requireExplicitCompat: true },
        strict: false,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
      });
      const compatSc4108 = compat.diagnostics.filter((d) => d.errorCode === "SC4108");
      expect(compatSc4108.length).toBeGreaterThanOrEqual(2);
      expect(compatSc4108.some((d) => d.message.includes("@supabase/supabase-js"))).toBe(false);
      expect(compatSc4108.every((d) => d.suggestion?.includes("publishAot: false"))).toBe(true);

      const compatWarnOnly = await compileProject({
        rootDir: join(root, "src"),
        outDir: join(root, "generated-warn"),
        publishAot: false,
        strict: false,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
      });
      const warnSc4108 = compatWarnOnly.diagnostics.filter((d) => d.errorCode === "SC4108");
      expect(warnSc4108).toHaveLength(2);
      expect(warnSc4108.every((d) => d.severity === "warn")).toBe(true);

      const strict = await compileProject({
        rootDir: join(root, "src"),
        outDir: join(root, "generated-strict"),
        publishAot: true,
        aotDependencies: { requireExplicitCompat: true },
        strict: false,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
      });
      const strictSc4108 = strict.diagnostics.filter((d) => d.errorCode === "SC4108");
      expect(strictSc4108).toHaveLength(2);
      expect(strictSc4108.every((d) => d.severity === "error")).toBe(true);
      expect(strictSc4108.some((d) => d.message.includes("@supabase/supabase-js"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("KNOWN_ZERO_EVAL_PACKAGE_SHIMS stays scoped to platform transitive deps and never rewrites user code", async () => {
    const {
      KNOWN_ZERO_EVAL_PACKAGE_SHIMS,
      applyKnownZeroEvalBundledOutputShims,
      applyKnownZeroEvalSourceShim,
    } = await import("./zero-eval-package-shims");
    expect(KNOWN_ZERO_EVAL_PACKAGE_SHIMS.map((s) => s.id)).toEqual([
      "pg-transitive-function-bind",
      "zenstack-transitive-zod-v4-jitless",
    ]);

    const fb = applyKnownZeroEvalSourceShim(
      "/app/node_modules/function-bind/implementation.js",
      new TextEncoder().encode("module.exports = Function('binder', 'return 1');"),
    );
    expect(fb).toBeDefined();
    expect(new TextDecoder().decode(fb!)).toContain("Function.prototype.bind");

    const userSource = "const F = Function; export const bad = new F('return 1');\n";
    expect(
      applyKnownZeroEvalSourceShim("/app/src/user-dynamic.ts", new TextEncoder().encode(userSource)),
    ).toBeUndefined();
    expect(
      applyKnownZeroEvalBundledOutputShims(userSource, ["/app/src/user-dynamic.ts"]),
    ).toBe(userSource);
    expect(
      applyKnownZeroEvalBundledOutputShims(userSource, [
        "/app/src/app.ts",
        "/app/node_modules/zod/v4/core/util.js",
      ]),
    ).toContain("Zod JIT disabled under zero-eval policy");
  });
});

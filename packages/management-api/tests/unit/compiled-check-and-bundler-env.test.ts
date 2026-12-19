import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Glob } from "bun";
import {
  ApplicationActivationHistoryPositionSchema,
  ApplicationConfigurationIdSchema,
  ApplicationDeployRequestSchema,
  ApplicationIdSchema,
  ApplicationReleaseIdSchema,
} from "@supacloud/delivery";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { authUserResultSchema } from "../../src/contracts/auth-user-mutations";
import { CreateBindingRequest } from "../../src/contracts/rust/jit-gateway";
import { TenantRegistrationEnvelope } from "../../src/contracts/rust/realtime-gateway";
import {
  createPrecompiledTypeBoxCheck,
  getPrecompiledTypeBoxCheck,
} from "../../src/utils/compiled-check";
import { dateSchema } from "../../src/utils/date-schema";
import { pgMetaRowSchemas, readPgMetaRows } from "../../src/utils/pg-meta-contract";

describe("createPrecompiledTypeBoxCheck & getPrecompiledTypeBoxCheck", () => {
  test("matches Value.Check across refined Date, BigInt, and uniqueItems schemas", () => {
    const complexSchema = Type.Object({
      createdAt: dateSchema,
      expiresAt: Type.Union([
        Type.Integer({ minimum: 0 }),
        Type.BigInt({ minimum: 0n }),
      ]),
      events: Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        uniqueItems: true,
      }),
    });
    const check = createPrecompiledTypeBoxCheck(complexSchema);

    const samples: unknown[] = [
      {
        createdAt: new Date("2026-12-19T00:00:00.000Z"),
        expiresAt: 42n,
        events: ["insert", "update"],
      },
      {
        createdAt: new Date("invalid"),
        expiresAt: 42n,
        events: ["insert"],
      },
      {
        createdAt: new Date("2026-12-19T00:00:00.000Z"),
        expiresAt: -1n,
        events: ["insert"],
      },
      {
        createdAt: new Date("2026-12-19T00:00:00.000Z"),
        expiresAt: 100,
        events: ["dup", "dup"],
      },
    ];

    for (const sample of samples) {
      expect(check(sample)).toBe(Value.Check(complexSchema, sample));
    }
  });

  test("matches Value.Check across delivery, auth, and Rust gateway contracts", () => {
    const schemaCases: Array<{ schema: Type.TSchema; samples: unknown[] }> = [
      {
        schema: ApplicationIdSchema,
        samples: ["reviews", "prod_env-1", "../escape", ""],
      },
      {
        schema: ApplicationReleaseIdSchema,
        samples: ["a".repeat(64), "Z".repeat(64), "short"],
      },
      {
        schema: ApplicationConfigurationIdSchema,
        samples: [
          "11111111-1111-4111-8111-111111111111",
          "not-a-uuid",
          123,
        ],
      },
      {
        schema: ApplicationActivationHistoryPositionSchema,
        samples: [
          {
            completed_at: "2026-12-19T00:00:00.000000Z",
            activation_id: "11111111-1111-4111-8111-111111111111",
          },
          { completed_at: "bad", activation_id: "bad" },
        ],
      },
      {
        schema: ApplicationDeployRequestSchema,
        samples: [
          {
            mutation_id: "11111111-1111-4111-8111-111111111111",
            release_id: "a".repeat(64),
            configuration_id: "22222222-2222-4222-8222-222222222222",
          },
          { mutation_id: "bad" },
        ],
      },
      {
        schema: authUserResultSchema,
        samples: [
          { id: "11111111-1111-4111-8111-111111111111", email: "dev@example.com" },
          null,
          {},
        ],
      },
      {
        schema: CreateBindingRequest,
        samples: [
          {
            credential_id: "cred_1",
            port: 15432,
            expires_at_ms: Date.now() + 60_000,
            allowed_networks: { ipv4: ["127.0.0.1/32"], ipv6: [] },
          },
          { credential_id: "" },
        ],
      },
      {
        schema: TenantRegistrationEnvelope,
        samples: [
          {
            tenant: {
              external_id: "proj_1",
              name: "Project proj_1",
              jwt_secret: "super-secret-jwt-token-1234567890",
              jwt_jwks: null,
              extensions: [],
            },
          },
          { tenant: null },
        ],
      },
    ];

    for (const { schema, samples } of schemaCases) {
      const check = createPrecompiledTypeBoxCheck(schema);
      for (const sample of samples) {
        expect(check(sample)).toBe(Value.Check(schema, sample));
      }
    }
  });

  test("memoizes compiled row validators by schema identity for pg-meta row decoding", () => {
    const first = getPrecompiledTypeBoxCheck(pgMetaRowSchemas.tables);
    const second = getPrecompiledTypeBoxCheck(pgMetaRowSchemas.tables);
    expect(first).toBe(second);

    const rows = readPgMetaRows(pgMetaRowSchemas.tables, [
      {
        schemaname: "public",
        tablename: "items",
        tableowner: "postgres",
        tablespace: null,
        hasindexes: true,
        hasrules: false,
        hastriggers: false,
      },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tablename).toBe("items");
  });

  test("eliminates direct Value.Check calls outside compiled-check fallback in management-api/src", async () => {
    const srcDir = path.resolve(import.meta.dir, "../../src");
    const offenders: string[] = [];
    for await (const relativePath of new Glob("**/*.ts").scan({ cwd: srcDir })) {
      const normalized = relativePath.replace(/\\/g, "/");
      if (normalized === "utils/compiled-check.ts") continue;
      const content = await Bun.file(path.join(srcDir, relativePath)).text();
      if (content.includes("Value.Check(")) {
        offenders.push(normalized);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("management-api Edge Function bundler env isolation", () => {
  test("edge-function.service disables env inlining and preserves runtime process.env.NODE_ENV", async () => {
    const serviceSource = await Bun.file(
      path.resolve(import.meta.dir, "../../src/services/edge-function.service.ts"),
    ).text();
    expect(serviceSource).toContain('env: "disable"');
    expect(serviceSource).toContain('"process.env.NODE_ENV": "process.env.NODE_ENV"');

    const scratch = await mkdtemp(path.join(tmpdir(), "sc-mgmt-bundle-env-"));
    const previousNodeEnv = process.env["NODE_ENV"];
    const previousHostSecret = process.env["HOST_ONLY_FLAG"];
    try {
      process.env["NODE_ENV"] = "production";
      process.env["HOST_ONLY_FLAG"] = "host-leaked-value";
      const entrypoint = path.join(scratch, "index.ts");
      const outdir = path.join(scratch, "out");
      await Bun.write(
        entrypoint,
        [
          "export default {",
          "  fetch() {",
          "    return Response.json({",
          '      env: process.env.NODE_ENV ?? "unset",',
          '      flag: process.env.HOST_ONLY_FLAG ?? "dynamic",',
          '      bunEnv: Bun.env.NODE_ENV ?? "unset",',
          '      bunFlag: Bun.env.HOST_ONLY_FLAG ?? "dynamic",',
          '      metaEnv: import.meta.env.NODE_ENV ?? "unset",',
          '      metaFlag: import.meta.env.HOST_ONLY_FLAG ?? "dynamic",',
          "    });",
          "  },",
          "};",
        ].join("\n"),
      );
      const result = await Bun.build({
        macros: false,
        env: "disable",
        define: {
          "process.env.NODE_ENV": "process.env.NODE_ENV",
        },
        entrypoints: [entrypoint],
        outdir,
        naming: "index.[ext]",
        target: "bun",
        minify: true,
      });
      expect(result.success).toBe(true);
      const output = await result.outputs[0]!.text();
      expect(output).toContain("process.env.NODE_ENV");
      expect(output).toContain("process.env.HOST_ONLY_FLAG");
      expect(output).toContain("Bun.env.NODE_ENV");
      expect(output).toContain("Bun.env.HOST_ONLY_FLAG");
      expect(output).toContain("import.meta.env.NODE_ENV");
      expect(output).toContain("import.meta.env.HOST_ONLY_FLAG");
      expect(output).not.toContain('"production"');
      expect(output).not.toContain("host-leaked-value");
    } finally {
      if (previousNodeEnv === undefined) delete process.env["NODE_ENV"];
      else process.env["NODE_ENV"] = previousNodeEnv;
      if (previousHostSecret === undefined) delete process.env["HOST_ONLY_FLAG"];
      else process.env["HOST_ONLY_FLAG"] = previousHostSecret;
      await rm(scratch, { recursive: true, force: true });
    }
  });

  test("createPrecompiledTypeBoxCheck degrades safely under --disallow-code-generation-from-strings", () => {
    const compiledCheckPath = path.resolve(import.meta.dir, "../../src/utils/compiled-check.ts");
    const proc = Bun.spawnSync({
      cmd: [
        process.execPath,
        "--disallow-code-generation-from-strings",
        "-e",
        [
          'import { Type } from "typebox";',
          `import { createPrecompiledTypeBoxCheck } from ${JSON.stringify(compiledCheckPath)};`,
          "const schema = Type.Object({ id: Type.String({ minLength: 1 }), count: Type.Integer({ minimum: 0 }) });",
          "const check = createPrecompiledTypeBoxCheck(schema);",
          'if (!check({ id: "ok", count: 2 }) || check({ id: "", count: -1 })) process.exit(1);',
        ].join(" "),
      ],
      cwd: path.resolve(import.meta.dir, "../.."),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
  });
});

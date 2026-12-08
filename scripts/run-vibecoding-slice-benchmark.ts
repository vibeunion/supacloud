import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileProject } from "../packages/compiler/src/index";
import { featureScaffold, featureTestingScaffold } from "../packages/cli/src/shared/tools/app-feature";
import { buildSliceScaffold } from "../packages/cli/src/shared/tools/app-slice";

function countNonBlankLines(content: string): number {
  return content.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

const SAMPLE_ZMODEL = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

plugin policy {
  provider = "@zenstackhq/plugin-policy"
}

type Principal {
  id String
  tenantId String
  @@auth()
}

enum OrderState {
  draft
  approved
}

model Order {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  title String
  state OrderState @default(draft)
  version Int @default(1)
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
}
`;

export async function runSliceVsFeatureBenchmark() {
  const legacyMap = {
    ...featureScaffold("orders", "Orders", {
      permission: "orders:approve",
      readPermission: "orders:read",
      rpc: "modelOrders",
      database: { source: "db/schema.ts", table: "public.orders", rowType: "OrderRow" },
    }),
    ...featureTestingScaffold("orders", "Orders", "public.orders"),
  };

  let legacyHandwrittenLoc = 0;
  for (const content of Object.values(legacyMap)) {
    legacyHandwrittenLoc += countNonBlankLines(content);
  }

  const root = await mkdtemp(join(tmpdir(), "supacloud-slice-bench-"));
  try {
    await mkdir(join(root, "zenstack"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });

    const repo = resolve(import.meta.dir, "..");
    const nm = join(root, "node_modules");
    await mkdir(join(nm, "@supacloud"), { recursive: true });
    await symlink(join(repo, "packages/app"), join(nm, "@supacloud/app"));
    await symlink(join(repo, "packages/commands"), join(nm, "@supacloud/commands"));
    await symlink(join(repo, "packages/contracts"), join(nm, "@supacloud/contracts"));
    await symlink(join(repo, "packages/db"), join(nm, "@supacloud/db"));
    await symlink(join(repo, "packages/cli/node_modules/typebox"), join(nm, "typebox"));
    await symlink(join(repo, "packages/cli/node_modules/effect"), join(nm, "effect"));
    await symlink(join(repo, "packages/cli/node_modules/elysia"), join(nm, "elysia"));

    await writeFile(join(root, "zenstack/schema.zmodel"), SAMPLE_ZMODEL, "utf8");
    await writeFile(join(root, "tsconfig.json"), JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        experimentalDecorators: true,
        exactOptionalPropertyTypes: true,
        noPropertyAccessFromIndexSignature: true,
        noUncheckedIndexedAccess: true,
        skipLibCheck: true,
        noEmit: true,
      },
      include: ["src/**/*.ts", "generated/**/*.ts"],
    }), "utf8");

    const slice = await buildSliceScaffold({
      root,
      model: "Order",
      permission: "orders:approve",
      rpc: "modelOrders",
    });

    let sliceHandwrittenLoc = 0;
    let sliceGeneratedLoc = 0;
    let sliceSrcFiles = 0;
    for (const file of slice.files) {
      await mkdir(join(root, file.path, ".."), { recursive: true });
      await writeFile(join(root, file.path), file.content, "utf8");
      const loc = countNonBlankLines(file.content);
      if (file.path.startsWith("src/")) {
        sliceHandwrittenLoc += loc;
        sliceSrcFiles += 1;
      } else {
        sliceGeneratedLoc += loc;
      }
    }

    const compiled = await compileProject({
      rootDir: join(root, "src"),
      outDir: join(root, "generated"),
      strict: true,
      zmodel: "zenstack/schema.zmodel",
      generateFeatureManifest: true,
      commandCapabilities: {
        requirePersistentAdapters: true,
        permission: true,
        rpc: {
          modelOrders: { boundary: "database", transaction: true, idempotency: true, audit: true },
        },
      },
    });
    const compilerErrors = compiled.diagnostics.filter((d) => d.severity === "error");

    const handwrittenReductionPct = legacyHandwrittenLoc > 0
      ? Number((((legacyHandwrittenLoc - sliceHandwrittenLoc) / legacyHandwrittenLoc) * 100).toFixed(2))
      : 0;

    return {
      legacyFeature: {
        fileCount: Object.keys(legacyMap).length,
        handwrittenLoc: legacyHandwrittenLoc,
      },
      zmodelSlice: {
        srcFileCount: sliceSrcFiles,
        handwrittenLoc: sliceHandwrittenLoc,
        generatedAndMigrationLoc: sliceGeneratedLoc,
        compilerErrorCount: compilerErrors.length,
        compilerStrictPassed: compilerErrors.length === 0,
      },
      handwrittenReductionPct,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const summary = await runSliceVsFeatureBenchmark();
  console.log(JSON.stringify(summary, null, 2));
}

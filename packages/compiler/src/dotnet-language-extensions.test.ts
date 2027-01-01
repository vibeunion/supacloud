import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  SPAN_MAP_KIND,
  compileSupaCloudMappedArtifact,
  createSupaCloudContentLoaderPlugin,
} from "./content-mapper";
import { runDeepGovernanceChecks } from "./deep-governance";
import { SupaCloudLanguageServer } from "./lsp";
import {
  clearRustAstEngineCache,
  disposeRustAstWorker,
  runRustAstBatchAsync,
} from "./rust-ast-engine";
import {
  compileStructuredTelemetryModule,
  type StructuredTelemetryRecord,
  type StructuredTelemetrySink,
} from "./structured-telemetry-aot";
import { supacloudVitePlugin } from "./vite-plugin";
import { verifySelfContainedZeroEvalBundle } from "./zero-eval-bundle";

const tempDirs: string[] = [];

afterEach(async () => {
  delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
  clearRustAstEngineCache();
  disposeRustAstWorker();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const SAMPLE_ZMODEL = [
  "datasource db {",
  '  provider = "postgresql"',
  "}",
  "",
  "type Principal {",
  "  id String",
  "  tenantId String",
  "  @@auth()",
  "}",
  "",
  "enum OrderStatus {",
  "  draft",
  "  paid",
  "}",
  "",
  "model CustomerRecord {",
  "  id String @id",
  '  name String @map("display_name")',
  '  @@map("customers")',
  '  @@allow("read", auth() != null)',
  "}",
  "",
  "model OrderRecord {",
  "  id String @id",
  '  tenantId String @map("tenant_id")',
  '  customerId String @map("customer_id")',
  "  status OrderStatus",
  '  totalCents Int @map("total_cents")',
  "  note String?",
  "  @@index([tenantId])",
  '  @@map("orders")',
  '  @@allow("read", auth() != null && tenantId == auth().tenantId)',
  "}",
  "",
].join("\n");

const SAMPLE_LINQ = [
  'from("OrderRecord")',
  '  .leftJoin("CustomerRecord", (o, c) => o.customerId === c.id)',
  "  .where((o, c, p) => o.tenantId === p.tenantId && o.totalCents >= p.minTotal && o.note !== null && c.name.startsWith(p.namePrefix))",
  "  .orderByDesc((o) => o.totalCents)",
  "  .limit(25)",
  "  .select((o, c) => ({",
  "    orderId: o.id,",
  "    status: o.status,",
  "    totalCents: o.totalCents,",
  "    customerName: c.name,",
  "  }))",
  "",
].join("\n");

const SAMPLE_LOGDEF = `${JSON.stringify(
  {
    namespace: "orders.billing",
    events: [
      {
        name: "orderSettled",
        eventId: 1001,
        level: "info",
        message: "Order {orderId:uuid} settled ({totalCents:int} cents) for {customerEmail:email} token={apiToken:secret}",
      },
    ],
  },
  null,
  2,
)}\n`;

describe(".NET / Metalama / Native-AOT language boundary extensions on Rust Oxc + TS 7.1", () => {
  test("compiles EF Core-style .linq queries to parameterized PostgreSQL SQL with verbatim UTF-16 & UTF-8 SpanMap parity across Rust Oxc and JS fallback", async () => {
    const root = await makeTempDir("sc-linq-parity-");
    await writeFile(join(root, "schema.zmodel"), SAMPLE_ZMODEL, "utf8");
    const linqFile = join(root, "src", "high-value-orders.linq");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(linqFile, SAMPLE_LINQ, "utf8");

    const rustArtifact = await compileSupaCloudMappedArtifact({
      fileName: linqFile,
      content: SAMPLE_LINQ,
      projectRoot: root,
      positionEncoding: "utf-16",
    });
    expect(rustArtifact.kind).toBe("linq");
    expect(rustArtifact.diagnostics).toEqual([]);
    expect(rustArtifact.compiledSql).toContain('LEFT JOIN "public"."customers" AS "t1"');
    expect(rustArtifact.compiledSql).toContain('("t0"."note" IS NOT NULL)');
    expect(rustArtifact.compiledSql).toContain('("t1"."display_name" LIKE ($3 || \'%\'))');
    expect(rustArtifact.virtualTypeScript).toContain("readonly customerName: string | null;");
    expect(rustArtifact.virtualTypeScript).toContain('readonly status: "draft" | "paid";');

    for (const seg of rustArtifact.mappings) {
      const [vs, vl, os, ol, kind] = seg;
      expect(kind).toBe(SPAN_MAP_KIND.Verbatim);
      expect(vl).toBe(ol);
      expect(rustArtifact.virtualTypeScript.slice(vs, vs + vl)).toBe(SAMPLE_LINQ.slice(os, os + ol));
    }

    // UTF-8 byte-offset SpanMap verification
    const utf8Artifact = await compileSupaCloudMappedArtifact({
      fileName: linqFile,
      content: SAMPLE_LINQ,
      projectRoot: root,
      positionEncoding: "utf-8",
    });
    const vBuf = Buffer.from(utf8Artifact.virtualTypeScript, "utf8");
    const oBuf = Buffer.from(SAMPLE_LINQ, "utf8");
    for (const [vs, vl, os, ol] of utf8Artifact.mappings) {
      expect(vBuf.subarray(vs, vs + vl).toString("utf8")).toBe(oBuf.subarray(os, os + ol).toString("utf8"));
    }

    // Zero-eval gate & JS fallback parity
    expect(() =>
      verifySelfContainedZeroEvalBundle(rustArtifact.runtimeJavaScript, { label: "orders.linq.js" }),
    ).not.toThrow();

    process.env["SUPACLOUD_DISABLE_RUST_AST"] = "1";
    clearRustAstEngineCache();
    const fallbackArtifact = await compileSupaCloudMappedArtifact({
      fileName: linqFile,
      content: SAMPLE_LINQ,
      projectRoot: root,
      positionEncoding: "utf-16",
    });
    expect(fallbackArtifact.diagnostics).toEqual([]);
    expect(fallbackArtifact.compiledSql).toBe(rustArtifact.compiledSql);

    // Rejects mutating operations (4105) and unknown properties (4103)
    delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
    clearRustAstEngineCache();
    const badLinq = 'from("OrderRecord").delete().where((o) => o.nonExistentField === "x")\n';
    const badRes = await compileSupaCloudMappedArtifact({
      fileName: linqFile,
      content: badLinq,
      projectRoot: root,
    });
    expect(badRes.diagnostics.map((d) => d.code)).toContain(4105);
    expect(badRes.diagnostics.map((d) => d.code)).toContain(4103);
  });

  test("compiles .NET [LoggerMessage] + Disposable (.logdef) with level short-circuit, PII redaction, and Symbol.dispose", async () => {
    const compiled = compileStructuredTelemetryModule(SAMPLE_LOGDEF, "utf-16");
    expect(compiled.diagnostics).toEqual([]);
    expect(() =>
      verifySelfContainedZeroEvalBundle(compiled.runtimeJavaScript, { label: "orders.logdef.js" }),
    ).not.toThrow();

    const mod = (await import(
      `data:text/javascript;base64,${Buffer.from(compiled.runtimeJavaScript, "utf8").toString("base64")}`
    )) as {
      logOrderSettled: (
        sink: StructuredTelemetrySink,
        fields: { orderId: string; totalCents: number; customerEmail: string; apiToken: string },
      ) => void;
      startOrderSettledScope: (
        sink: StructuredTelemetrySink,
        fields: { orderId: string; totalCents: number; customerEmail: string; apiToken: string },
      ) => { [key: symbol]: () => void; end: () => number; eventId: number };
    };

    const records: Array<StructuredTelemetryRecord<Record<string, unknown>>> = [];
    let enabled = false;
    const sink: StructuredTelemetrySink = {
      isLevelEnabled: () => enabled,
      emit: (rec) => records.push(rec as StructuredTelemetryRecord<Record<string, unknown>>),
    };

    // Level disabled -> zero records emitted
    mod.logOrderSettled(sink, {
      orderId: "ord_01",
      totalCents: 4900,
      customerEmail: "alice@example.com",
      apiToken: "sk_live_top_secret",
    });
    expect(records).toHaveLength(0);

    // Level enabled -> pre-tokenized message with email masked & secret redacted
    enabled = true;
    mod.logOrderSettled(sink, {
      orderId: "ord_01",
      totalCents: 4900,
      customerEmail: "alice@example.com",
      apiToken: "sk_live_top_secret",
    });
    expect(records).toHaveLength(1);
    expect(records[0]?.eventId).toBe(1001);
    expect(records[0]?.message).toContain("a***@example.com");
    expect(records[0]?.message).toContain("token=[REDACTED]");
    expect(records[0]?.message).not.toContain("sk_live_top_secret");
    expect(records[0]?.fields["apiToken"]).toBe("[REDACTED]");

    // Explicit Resource Management (`Symbol.dispose`) deterministic scope completion
    const disposeSym = typeof Symbol.dispose === "symbol" ? Symbol.dispose : Symbol.for("Symbol.dispose");
    const scope = mod.startOrderSettledScope(sink, {
      orderId: "ord_02",
      totalCents: 9900,
      customerEmail: "bob@example.com",
      apiToken: "sk_live_2",
    });
    expect(scope.eventId).toBe(1001);
    scope[disposeSym]?.();
    expect(records).toHaveLength(2);
    expect(records[1]?.fields["durationMs"]).toBeGreaterThanOrEqual(0);
  });

  test("end-to-end TypeScript 7.1.2 (tsc --noEmit --runExternalCode), BunPlugin, VitePlugin, LSP Hover, and persistent NDJSON worker integration", async () => {
    // 1. Concurrent multiplexing over persistent NDJSON worker
    const concurrentBatches = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        runRustAstBatchAsync(
          [{ file: `src/m${String(idx)}.ts`, content: `export const v${String(idx)} = process.env.KEY_${String(idx)};` }],
          { archSummary: true },
        ),
      ),
    );
    for (let idx = 0; idx < 6; idx += 1) {
      expect(concurrentBatches[idx]?.[0]?.archSummary?.envReads[0]?.name).toBe(`KEY_${String(idx)}`);
    }

    // 2. Vanilla TypeScript 7.1.2 (`tsc --noEmit --runExternalCode`) type-checking `.linq` and `.logdef`
    const compilerPkgDir = resolve(import.meta.dir, "..");
    const tscBin = resolve(compilerPkgDir, "node_modules", ".bin", "tsc");
    const root = await makeTempDir("sc-dotnet-tsc-e2e-");
    await mkdir(join(root, "node_modules", "@supacloud"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });
    await symlink(compilerPkgDir, join(root, "node_modules", "@supacloud", "compiler"));

    await writeFile(join(root, "schema.zmodel"), SAMPLE_ZMODEL, "utf8");
    const linqPath = join(root, "src", "orders.linq");
    const logdefPath = join(root, "src", "orders.logdef");
    await writeFile(linqPath, SAMPLE_LINQ, "utf8");
    await writeFile(logdefPath, SAMPLE_LOGDEF, "utf8");
    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ESNext",
            lib: ["ESNext"],
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
          },
          include: ["src/**/*.ts"],
          contentMappers: [{ package: "@supacloud/compiler" }],
        },
        null,
        2,
      ),
      "utf8",
    );

    await writeFile(
      join(root, "src", "service.ts"),
      [
        'import ordersQuery, { type SqlParams, type SqlRow } from "./orders.linq";',
        'import { logOrderSettled, startOrderSettledScope, type StructuredTelemetrySink } from "./orders.logdef";',
        "",
        "export const validParams: SqlParams = {",
        '  tenantId: "t_1",',
        "  minTotal: 500,",
        '  namePrefix: "VIP",',
        "};",
        "export function summarizeRow(row: SqlRow, sink: StructuredTelemetrySink): string {",
        "  using _scope = startOrderSettledScope(sink, {",
        "    orderId: row.orderId,",
        "    totalCents: row.totalCents,",
        '    customerEmail: "vip@example.com",',
        '    apiToken: "secret",',
        "  });",
        "  logOrderSettled(sink, {",
        "    orderId: row.orderId,",
        "    totalCents: row.totalCents,",
        '    customerEmail: "vip@example.com",',
        '    apiToken: "secret",',
        "  });",
        '  return `${ordersQuery.sha256}:${row.status}:${row.customerName ?? "anon"}`;',
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const passProc = Bun.spawn([tscBin, "-p", join(root, "tsconfig.json"), "--noEmit", "--runExternalCode"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [passCode, passOut, passErr] = await Promise.all([
      passProc.exited,
      new Response(passProc.stdout).text(),
      new Response(passProc.stderr).text(),
    ]);
    expect({ passCode, passOut, passErr }).toEqual({ passCode: 0, passOut: "", passErr: "" });

    // Negative check: passing string to `minTotal: number` in `.linq` SqlParams MUST fail vanilla tsgo with TS2322!
    await writeFile(
      join(root, "src", "service.ts"),
      [
        'import { type SqlParams } from "./orders.linq";',
        'export const badParams: SqlParams = { tenantId: "t_1", minTotal: "wrong", namePrefix: "VIP" };',
        "",
      ].join("\n"),
      "utf8",
    );
    const failProc = Bun.spawn([tscBin, "-p", join(root, "tsconfig.json"), "--noEmit", "--runExternalCode"], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [failCode, failOut] = await Promise.all([
      failProc.exited,
      new Response(failProc.stdout).text(),
    ]);
    expect(failCode).not.toBe(0);
    expect(failOut).toContain("TS2322");

    // 3. Paired BunPlugin & VitePlugin zero-drift runtime loading
    const bunLoader = createSupaCloudContentLoaderPlugin({ projectRoot: root });
    const loadedByPath = new Map<string, string>();
    bunLoader.setup({
      onLoad(_opts, cb) {
        void Promise.all([cb({ path: linqPath }), cb({ path: logdefPath })]).then(([l1, l2]) => {
          loadedByPath.set(linqPath, l1.contents);
          loadedByPath.set(logdefPath, l2.contents);
        });
      },
    });
    await Bun.sleep(30);
    expect(loadedByPath.get(linqPath)).toContain('"sourceLanguage":"linq"');

    const vitePlugin = supacloudVitePlugin({ projectRoot: root });
    const viteLinqJs = await vitePlugin.load?.(`${linqPath}?import`);
    expect(viteLinqJs).toBe(loadedByPath.get(linqPath));

    // 4. SupaCloudLanguageServer Hover preview & live SC4255 composite-index diagnostics on `.linq`
    const notifications: Array<{ method: string; params?: unknown }> = [];
    const lsp = new SupaCloudLanguageServer({
      rootDir: root,
      onNotification: (n) => notifications.push(n),
    });
    const linqUri = pathToFileURL(linqPath).toString();
    await lsp.handleMessage({
      method: "textDocument/didOpen",
      params: { textDocument: { uri: linqUri, text: SAMPLE_LINQ } },
    });

    const initialLinqDiagNotif = [...notifications].reverse().find(
      (n) => n.method === "textDocument/publishDiagnostics" && (n.params as { uri?: string }).uri === linqUri,
    )?.params as { diagnostics?: Array<{ code?: string; severity?: number; message?: string; range?: { start?: { line?: number } } }> } | undefined;
    expect(initialLinqDiagNotif?.diagnostics).toHaveLength(1);
    expect(initialLinqDiagNotif?.diagnostics?.[0]).toMatchObject({
      code: "SC4255",
      severity: 2,
      range: { start: { line: 2 } },
    });
    expect(initialLinqDiagNotif?.diagnostics?.[0]?.message).toContain("public.orders (OrderRecord)");

    const hoverRes = await lsp.handleMessage({
      id: 10,
      method: "textDocument/hover",
      params: { textDocument: { uri: linqUri }, position: { line: 0, character: 2 } },
    });
    const hoverMd = ((hoverRes?.result as { contents?: { value?: string } } | null)?.contents?.value) ?? "";
    expect(hoverMd).toContain("EF Core LINQ → PostgreSQL Prepared Query (Rust Oxc)");
    expect(hoverMd).toContain("Warning (`SC4255`)");
    expect(hoverMd).toContain("@@index([tenantId, totalCents])");
    expect(hoverMd).toContain('LEFT JOIN "public"."customers"');

    // Live edit `schema.zmodel` in LSP adding `@@index([tenantId, totalCents])` -> automatically clears SC4255 on open `.linq`
    const zmodelUri = pathToFileURL(join(root, "schema.zmodel")).toString();
    const indexedZmodel = SAMPLE_ZMODEL.replace("  @@index([tenantId])", "  @@index([tenantId, totalCents])");
    await lsp.handleMessage({
      method: "textDocument/didOpen",
      params: { textDocument: { uri: zmodelUri, text: indexedZmodel } },
    });
    const clearedLinqDiagNotif = [...notifications].reverse().find(
      (n) => n.method === "textDocument/publishDiagnostics" && (n.params as { uri?: string }).uri === linqUri,
    )?.params as { diagnostics?: unknown[] } | undefined;
    expect(clearedLinqDiagNotif?.diagnostics).toEqual([]);

    const coveredHoverRes = await lsp.handleMessage({
      id: 11,
      method: "textDocument/hover",
      params: { textDocument: { uri: linqUri }, position: { line: 0, character: 2 } },
    });
    const coveredHoverMd = ((coveredHoverRes?.result as { contents?: { value?: string } } | null)?.contents?.value) ?? "";
    expect(coveredHoverMd).toContain("All queried B-tree E-S-R access paths covered");
    await lsp.dispose();

    // 5. Project-wide deep governance (`runDeepGovernanceChecks`) emits SC4255 and clears via SQL migration
    const deepBefore = await runDeepGovernanceChecks({
      graph: { modules: [], externalTokens: [] },
      options: { rootDir: join(root, "src"), outDir: join(root, "generated"), zmodel: "schema.zmodel" },
    });
    const sc4255Before = deepBefore.filter((d) => d.errorCode === "SC4255");
    expect(sc4255Before).toHaveLength(1);
    expect(sc4255Before[0]).toMatchObject({ file: "orders.linq", line: 3, severity: "warn" });

    await mkdir(join(root, "migrations"), { recursive: true });
    await writeFile(
      join(root, "migrations", "0001_orders_esr.sql"),
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "idx_orders_tenant_total_linq" ON "public"."orders" ("tenant_id", "total_cents" DESC);\n',
      "utf8",
    );
    const deepAfter = await runDeepGovernanceChecks({
      graph: { modules: [], externalTokens: [] },
      options: { rootDir: join(root, "src"), outDir: join(root, "generated"), zmodel: "schema.zmodel" },
    });
    expect(deepAfter.filter((d) => d.errorCode === "SC4255")).toEqual([]);
  });

  test("LSP CodeAction QuickFix (add_zmodel_composite_index) repairs schema.zmodel and clears SC4255 across open .linq and .read.sql buffers", async () => {
    const root = await makeTempDir("sc-lsp-quickfix-e2e-");
    await mkdir(join(root, "src"), { recursive: true });
    const zmodelPath = join(root, "schema.zmodel");
    const linqPath = join(root, "src", "orders.linq");
    const readSqlPath = join(root, "src", "orders.read.sql");
    const sampleReadSql = [
      "SELECT o.id, o.total_cents, c.display_name",
      "FROM public.orders o",
      "LEFT JOIN public.customers c ON o.customer_id = c.id",
      "WHERE o.tenant_id = :tenantId::uuid AND o.total_cents >= :minTotal::int",
      "ORDER BY o.total_cents DESC",
      "LIMIT 25;",
      "",
    ].join("\n");

    await writeFile(zmodelPath, SAMPLE_ZMODEL, "utf8");
    await writeFile(linqPath, SAMPLE_LINQ, "utf8");
    await writeFile(readSqlPath, sampleReadSql, "utf8");

    const notifications: Array<{ method: string; params?: unknown }> = [];
    const lsp = new SupaCloudLanguageServer({
      rootDir: root,
      onNotification: (n) => notifications.push(n),
    });

    const linqUri = pathToFileURL(linqPath).toString();
    const readSqlUri = pathToFileURL(readSqlPath).toString();

    await lsp.handleMessage({
      method: "textDocument/didOpen",
      params: { textDocument: { uri: linqUri, text: SAMPLE_LINQ } },
    });
    await lsp.handleMessage({
      method: "textDocument/didOpen",
      params: { textDocument: { uri: readSqlUri, text: sampleReadSql } },
    });

    const initialReadSqlNotif = [...notifications].reverse().find(
      (n) => n.method === "textDocument/publishDiagnostics" && (n.params as { uri?: string }).uri === readSqlUri,
    )?.params as { diagnostics?: Array<{ code?: string; severity?: number }> } | undefined;
    expect(initialReadSqlNotif?.diagnostics).toHaveLength(1);
    expect(initialReadSqlNotif?.diagnostics?.[0]).toMatchObject({
      code: "SC4255",
      severity: 2,
    });

    const sqlHoverRes = await lsp.handleMessage({
      id: 21,
      method: "textDocument/hover",
      params: { textDocument: { uri: readSqlUri }, position: { line: 0, character: 2 } },
    });
    const sqlHoverMd = ((sqlHoverRes?.result as { contents?: { value?: string } } | null)?.contents?.value) ?? "";
    expect(sqlHoverMd).toContain("Governed `.read.sql` → Typed PostgreSQL Query");
    expect(sqlHoverMd).toContain("Warning (`SC4255`)");
    expect(sqlHoverMd).toContain("@@index([tenantId, totalCents])");

    const codeActionRes = await lsp.handleMessage({
      id: 22,
      method: "textDocument/codeAction",
      params: {
        textDocument: { uri: readSqlUri },
        range: { start: { line: 0, character: 0 }, end: { line: 5, character: 0 } },
      },
    });
    const actions = (codeActionRes?.result as Array<{
      title: string;
      kind: string;
      command?: { command: string; arguments: unknown[] };
    }>) ?? [];
    const quickFix = actions.find((a) => a.title.includes("add_zmodel_composite_index"));
    expect(quickFix).toBeDefined();
    expect(quickFix?.kind).toBe("quickfix");

    const execRes = await lsp.handleMessage({
      id: 23,
      method: "workspace/executeCommand",
      params: {
        command: quickFix!.command!.command,
        arguments: quickFix!.command!.arguments,
      },
    });
    expect((execRes?.result as { changed?: boolean } | null)?.changed).toBe(true);

    const repairedZmodel = await readFile(zmodelPath, "utf8");
    expect(repairedZmodel).toContain("@@index([tenantId, totalCents])");

    const latestLinqNotif = [...notifications].reverse().find(
      (n) => n.method === "textDocument/publishDiagnostics" && (n.params as { uri?: string }).uri === linqUri,
    )?.params as { diagnostics?: unknown[] } | undefined;
    const latestReadSqlNotif = [...notifications].reverse().find(
      (n) => n.method === "textDocument/publishDiagnostics" && (n.params as { uri?: string }).uri === readSqlUri,
    )?.params as { diagnostics?: unknown[] } | undefined;
    expect(latestLinqNotif?.diagnostics).toEqual([]);
    expect(latestReadSqlNotif?.diagnostics).toEqual([]);

    await lsp.dispose();
  });

  test("compiles .linq groupBy/having aggregates (count/countDistinct/sum/min/max), distinct, and Keyset Cursor pagination with Rust/JS parity & live PGlite execution", async () => {
    const root = await makeTempDir("sc-linq-groupby-cursor-");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "schema.zmodel"), SAMPLE_ZMODEL, "utf8");

    const groupLinq = [
      'from("OrderRecord")',
      "  .where((o, p) => o.tenantId === p.tenantId)",
      "  .groupBy((o) => ({ status: o.status, customerId: o.customerId }))",
      "  .having((o, g, p) => g.count() >= p.minOrders && g.sum(o.totalCents) >= p.minRevenue)",
      "  .orderByDesc((o, g) => g.sum(o.totalCents))",
      "  .select((o, g) => ({",
      "    status: g.key.status,",
      "    customerId: o.customerId,",
      "    orderCount: g.count(),",
      "    distinctCustomers: g.countDistinct(o.customerId),",
      "    totalRevenue: g.sum(o.totalCents),",
      "    minOrderCents: g.min(o.totalCents),",
      "    maxOrderCents: g.max(o.totalCents),",
      "  }))",
      "",
    ].join("\n");

    const cursorTupleLinq = [
      'from("OrderRecord")',
      "  .where((o, p) => o.tenantId === p.tenantId)",
      "  .orderByDesc((o) => o.totalCents)",
      "  .thenByDesc((o) => o.id)",
      "  .afterCursor((p) => ({ totalCents: p.afterTotal, id: p.afterId }))",
      "  .limit(2)",
      "  .select((o) => ({ id: o.id, totalCents: o.totalCents }))",
      "",
    ].join("\n");

    const mixedDirCursorLinq = [
      'from("OrderRecord")',
      "  .where((o, p) => o.tenantId === p.tenantId)",
      "  .orderByDesc((o) => o.totalCents)",
      "  .thenBy((o) => o.id)",
      "  .afterCursor()",
      "  .limit(2)",
      "  .select((o) => ({ id: o.id, totalCents: o.totalCents }))",
      "",
    ].join("\n");

    const distinctLinq = [
      'from("OrderRecord")',
      "  .where((o, p) => o.tenantId === p.tenantId)",
      "  .distinct()",
      "  .select((o) => ({ status: o.status }))",
      "",
    ].join("\n");

    const groupFile = join(root, "src", "revenue-by-status.linq");
    const cursorFile = join(root, "src", "orders-page.linq");
    const mixedFile = join(root, "src", "orders-mixed-page.linq");
    const distinctFile = join(root, "src", "distinct-statuses.linq");

    const rustGroup = await compileSupaCloudMappedArtifact({ fileName: groupFile, content: groupLinq, projectRoot: root });
    const rustCursor = await compileSupaCloudMappedArtifact({ fileName: cursorFile, content: cursorTupleLinq, projectRoot: root });
    const rustMixed = await compileSupaCloudMappedArtifact({ fileName: mixedFile, content: mixedDirCursorLinq, projectRoot: root });
    const rustDistinct = await compileSupaCloudMappedArtifact({ fileName: distinctFile, content: distinctLinq, projectRoot: root });

    expect(rustGroup.diagnostics).toEqual([]);
    expect(rustCursor.diagnostics).toEqual([]);
    expect(rustMixed.diagnostics).toEqual([]);
    expect(rustDistinct.diagnostics).toEqual([]);

    expect(rustGroup.compiledSql).toContain('GROUP BY "t0"."status", "t0"."customer_id"');
    expect(rustGroup.compiledSql).toContain('HAVING ((COUNT(*)::int >= $2) AND (SUM("t0"."total_cents")::double precision >= $3))');
    expect(rustGroup.virtualTypeScript).toContain("readonly orderCount: number;");
    expect(rustGroup.virtualTypeScript).toContain("readonly totalRevenue: number | null;");
    expect(rustCursor.compiledSql).toContain('(("t0"."total_cents", "t0"."id") < ($2, $3))');
    expect(rustMixed.compiledSql).toContain('(("t0"."total_cents" < $2) OR (("t0"."total_cents" = $2) AND ("t0"."id" > $3)))');
    expect(rustMixed.virtualTypeScript).toContain("readonly afterTotalCents: number;");
    expect(rustMixed.virtualTypeScript).toContain("readonly afterId: string;");
    expect(rustDistinct.compiledSql).toContain('SELECT DISTINCT "t0"."status" AS "status"');

    // JS fallback parity under SUPACLOUD_DISABLE_RUST_AST=1
    process.env["SUPACLOUD_DISABLE_RUST_AST"] = "1";
    clearRustAstEngineCache();
    const jsGroup = await compileSupaCloudMappedArtifact({ fileName: groupFile, content: groupLinq, projectRoot: root });
    const jsCursor = await compileSupaCloudMappedArtifact({ fileName: cursorFile, content: cursorTupleLinq, projectRoot: root });
    const jsMixed = await compileSupaCloudMappedArtifact({ fileName: mixedFile, content: mixedDirCursorLinq, projectRoot: root });
    const jsDistinct = await compileSupaCloudMappedArtifact({ fileName: distinctFile, content: distinctLinq, projectRoot: root });
    expect(jsGroup.compiledSql).toBe(rustGroup.compiledSql);
    expect(jsCursor.compiledSql).toBe(rustCursor.compiledSql);
    expect(jsMixed.compiledSql).toBe(rustMixed.compiledSql);
    expect(jsDistinct.compiledSql).toBe(rustDistinct.compiledSql);
    delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
    clearRustAstEngineCache();

    // Negative safety gates: ungrouped column (4107), cursor without orderBy (4108), cursor + offset (4108)
    const badUngrouped = await compileSupaCloudMappedArtifact({
      fileName: groupFile,
      content: 'from("OrderRecord").groupBy((o) => o.status).select((o, g) => ({ status: o.status, leakedNote: o.note, cnt: g.count() }))\n',
      projectRoot: root,
    });
    expect(badUngrouped.diagnostics.map((d) => d.code)).toContain(4107);

    const badCursorNoOrder = await compileSupaCloudMappedArtifact({
      fileName: cursorFile,
      content: 'from("OrderRecord").afterCursor().limit(10)\n',
      projectRoot: root,
    });
    expect(badCursorNoOrder.diagnostics.map((d) => d.code)).toContain(4108);

    const badCursorWithOffset = await compileSupaCloudMappedArtifact({
      fileName: cursorFile,
      content: 'from("OrderRecord").orderBy((o) => o.id).afterCursor().offset(10)\n',
      projectRoot: root,
    });
    expect(badCursorWithOffset.diagnostics.map((d) => d.code)).toContain(4108);

    // Execute compiled .linq SQL directly against live embedded PostgreSQL 18 (PGlite)!
    const pgliteCandidates = [
      resolve(import.meta.dir, "../../supacloud-js/node_modules/@electric-sql/pglite/dist/index.js"),
      resolve(import.meta.dir, "../../../../../packages/supacloud-js/node_modules/@electric-sql/pglite/dist/index.js"),
    ];
    const pgliteEntry = pgliteCandidates.find((p) => Bun.file(p).size > 0);
    expect(pgliteEntry).toBeDefined();
    const { PGlite } = (await import(pathToFileURL(pgliteEntry!).href)) as {
      PGlite: new () => {
        waitReady: Promise<void>;
        exec: (sql: string) => Promise<void>;
        query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>;
        close: () => Promise<void>;
      };
    };
    const pg = new PGlite();
    await pg.waitReady;
    try {
      await pg.exec(`
        CREATE TABLE public.orders (
          id text PRIMARY KEY,
          tenant_id text NOT NULL,
          customer_id text NOT NULL,
          status text NOT NULL,
          total_cents integer NOT NULL,
          note text
        );
        INSERT INTO public.orders (id, tenant_id, customer_id, status, total_cents) VALUES
          ('ord_1', 't_1', 'c_1', 'paid', 5000),
          ('ord_2', 't_1', 'c_1', 'paid', 3000),
          ('ord_3', 't_1', 'c_1', 'paid', 3000),
          ('ord_4', 't_1', 'c_2', 'paid', 2000),
          ('ord_5', 't_1', 'c_3', 'draft', 9000);
      `);

      const aggRows = await pg.query<{
        status: string;
        customerId: string;
        orderCount: number;
        distinctCustomers: number;
        totalRevenue: number;
        minOrderCents: number;
        maxOrderCents: number;
      }>(rustGroup.compiledSql!, ["t_1", 2, 10000]);
      expect(aggRows.rows).toEqual([
        {
          status: "paid",
          customerId: "c_1",
          orderCount: 3,
          distinctCustomers: 1,
          totalRevenue: 11000,
          minOrderCents: 3000,
          maxOrderCents: 5000,
        },
      ]);

      // Multi-page Keyset Cursor walk across tie-broken total_cents=3000 rows (`ord_3` -> `ord_2` -> `ord_4`)
      const page1 = await pg.query<{ id: string; totalCents: number }>(
        rustCursor.compiledSql!,
        ["t_1", 999999, "zzzz"],
      );
      expect(page1.rows).toEqual([
        { id: "ord_5", totalCents: 9000 },
        { id: "ord_1", totalCents: 5000 },
      ]);
      const last1 = page1.rows[page1.rows.length - 1]!;
      const page2 = await pg.query<{ id: string; totalCents: number }>(
        rustCursor.compiledSql!,
        ["t_1", last1.totalCents, last1.id],
      );
      expect(page2.rows).toEqual([
        { id: "ord_3", totalCents: 3000 },
        { id: "ord_2", totalCents: 3000 },
      ]);
      const last2 = page2.rows[page2.rows.length - 1]!;
      const page3 = await pg.query<{ id: string; totalCents: number }>(
        rustCursor.compiledSql!,
        ["t_1", last2.totalCents, last2.id],
      );
      expect(page3.rows).toEqual([{ id: "ord_4", totalCents: 2000 }]);
    } finally {
      await pg.close();
    }
  });
});

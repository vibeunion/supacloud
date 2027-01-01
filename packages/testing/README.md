# @supacloud/testing

Zero-runtime-coupling test harness for SupaCloud applications, static AOP pipelines, durable `@Command` suites, HTTP contracts, and PostgreSQL / PGlite RLS matrices.

Uses structural TypeScript interfaces so tests run seamlessly against `@supacloud/app` modules, `@supacloud/host` (`Bun.serve` / Web Standard `fetch`), `Bun.sql`, or in-process `PgliteTestDatabase`.

## Core Test Primitives

### 1. Module DI Overrides (`createTestModule` / `createTestModuleHarness`)

```ts
import { createTestModule } from "@supacloud/testing";
import { OrdersModule } from "../src/features/orders/orders.module";

const harness = createTestModule(OrdersModule, [
  { provide: ORDER_GATEWAY, useValue: fakeOrderGateway },
]);
```

### 2. HTTP & Error Protocol Assertions (`testRequest` / `testJson` / `testJsonError` / `createHttpTestBackend`)

```ts
import { testJson, testJsonError } from "@supacloud/testing";

const ok = await testJson(app, "POST", "/orders/123/approve", {
  headers: { authorization: "Bearer ...", "idempotency-key": "op-1" },
  body: { note: "ship" },
  expectStatus: 200,
});

const denied = await testJsonError(app, "POST", "/orders/123/approve", {
  expectStatus: 403,
  expectCode: "FORBIDDEN",
});
```

### 3. Durable Command Contract Suite (`runDurableCommandContractSuite`)

Verifies idempotency replay (`verifyCommandIdempotency`), same-key payload conflict rejection, optimistic-lock concurrency (`verifyCommandConcurrency`), and atomic receipt + audit rollback (`verifyCommandRollbackAtomicity`).

### 4. PostgreSQL & PGlite RLS Matrix Verification (`runRlsMatrix` / `createPgliteTestEngine`)

- `buildRlsMatrixFromCatalog` + `runRlsMatrix` + `assertRlsMatrix`: Exhaustively probes `SELECT` / `INSERT` / `UPDATE` / `DELETE` across `anon`, `authenticated` (cross-tenant vs. owner), and `service_role` contexts against compiled ZModel/SQL catalogs.
- `runSqlTests`, `withRollbackTransaction`, `assertPolicyAllows`, `assertPolicyDenies`: Rollback-isolated SQL policy assertions.
- `defineModelFactory` & `seedModels`: Deterministic model fixture builders grounded in `DataCatalog` metadata.
- `createPgliteTestEngine` & `PGMQ_SQL`: Fast local in-memory PostgreSQL + PGMQ test harness when a native PostgreSQL daemon is unavailable.

### 5. Declarative `.aspect-test.ts` Snapshot, Golden QuickFix & Offline HTML Weaving Suites

Aligned with `Metalama.Testing.AspectTesting`, `runAspectTestScenario` and `runDeclarativeAspectTest` verify 8-tier Fabric weaving, inline `// @expect-diagnostic SCxxxx` assertions, `.snap` pipeline outputs, `.fixed.ts` AST QuickFix golden baselines, and zero-JS dual-pane HTML weaving reports (`htmlReportPath`):

```ts
import { runDeclarativeAspectTest } from "@supacloud/compiler/aspect-snapshot-harness";

const result = await runDeclarativeAspectTest({
  sourceText: await Bun.file("./fixtures/orders.aspect-test.ts").text(),
  htmlReportPath: "./reports/orders-aspect-test.html",
});
```

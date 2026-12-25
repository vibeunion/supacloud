# @supacloud/testing

Dependency-free testing utilities for SupaCloud applications. Uses structural typing so it works cleanly with `@supacloud/app` modules, `@supacloud/host` (`Bun.serve` / Web Standard `fetch`), optional `@supacloud/elysia` adapters, and any PostgreSQL executor without coupling test helpers to runtime dependencies.

## 1. Provider Overrides (`createTestModule`)

Instantiate an `@Module` with isolated fake providers using static `@Injectable()` / `@Inject()` metadata:

```ts
import { createTestModule } from "@supacloud/testing";

const container = createTestModule(caseModuleMeta, [
  { token: CASE_REPOSITORY, useValue: fakeRepository },
]);

const command = container.createCaseCommand as CreateCaseCommand;
```

## 2. In-Memory HTTP Assertions (`testRequest`, `testJson`, `testJsonError`)

Dispatch Web Standard `Request` calls directly against `@supacloud/host` (`app.fetch` / `app.handle`) or Elysia instances:

```ts
import { testJson, testJsonError, testRequest } from "@supacloud/testing";

const res = await testRequest(app, "/health");
const { status, body } = await testJson<{ id: string }>(app, "/cases", {
  method: "POST",
  body: JSON.stringify({ title: "hello" }),
});

await testJsonError(app, "/cases/forbidden", {
  status: 403,
  code: "FORBIDDEN",
});
```

## 3. Multi-Persona RLS Matrix & SQL Transaction Tests

Verify `ENABLE` + `FORCE ROW LEVEL SECURITY` across multiple personas (`anon`, `tenantA`, `tenantB`, `admin`) using `defineRlsMatrix` / `runRlsMatrix` (paired with compiler-emitted `generated/rls-matrix.ts` and `supacloud lite auth_dev_tokens`), or run rollback-isolated `.sql` test segments:

```ts
import { assertPolicyAllows, assertPolicyDenies, runSqlTests } from "@supacloud/testing";

const results = await runSqlTests(executor, ["sql/cases.test.sql"]);
expect(results.every((r) => r.passed)).toBe(true);

await assertPolicyAllows(userExecutor, "SELECT * FROM cases WHERE id = $1", { params: [id] });
await assertPolicyDenies(anonExecutor, "DELETE FROM cases");
```

See [Application Framework Guide](../../docs/application-framework.md) and [Database Governance](../../docs/database-governance.md).

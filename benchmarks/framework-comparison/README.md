# Framework comparison benchmark

This benchmark compares the same small HTTP contract across SupaCloud's runtime
hosts and native mainstream framework installations:

- **SupaCloud native AOT binary** (`@supacloud/elysia/bun-native` compiled with `bun build --compile --bytecode --trim --format=esm`);
- **SupaCloud native `Bun.serve` host** (`@supacloud/elysia/bun-native` with `requireStaticValidators: true` and compiler-emitted static TypeBox `Code()` AOT route validators);
- **SupaCloud compiled Elysia 2 adapter** (`@supacloud/elysia` on Bun);
- **Native Elysia 2** on Bun with the same TypeBox contracts;
- **Hono 4** on Bun with precompiled TypeBox `Compile()` checks;
- **Gin** on Go 1.27 (`go-playground/validator` tags);
- **Fastify 5** on Node 24 (TypeBox JSON Schema + Ajv `coerceTypes: false`);
- **NestJS 12** on `@nestjs/platform-node` and `@nestjs/platform-express`;
- **Express 5** on Node 24 (TypeBox `Value.Check` middleware).

Every adapter validates the same request contract; an unvalidated bare transport
baseline is excluded. Before each run, `generate.mjs` parses `controller.ts` AST
with `@supacloud/compiler` to emit static TypeBox `Code()` route validators
(`__aotValidate_Params`, `__aotValidate_Body`) and positional direct invokers,
and verifies zero `eval` / `new Function` in the generated module.

Every adapter starts in a fresh child process each round, rotating adapter and
scenario order across rounds. Before timing, every adapter must accept zero and
empty strings (`{"value":0,"label":""}`) and reject missing, null, malformed and
incorrectly typed body fields with HTTP 4xx.

Two load client drivers are supported via `--client`:

- `--client go-loadgen`: compiled Go `net/http` keep-alive load generator (`loadgen/`), avoiding single-thread Node `fetch` client saturation on multi-core hosts while enforcing exact JSON payload equality;
- `--client node-fetch` (default): single-process Node `fetch` client preserved for historical comparability.

Run locally after installing Bun 1.5+, Node 24+ and Go 1.26+:

```sh
for package in contracts delivery commands db compiler app elysia; do
  (cd "packages/$package" && bun install --frozen-lockfile && bun run build)
done
cd benchmarks/framework-comparison
bun install --frozen-lockfile
node --test test/*.test.mjs
node runner.mjs --client go-loadgen --requests 10000 --rounds 5 --concurrency 64 --output report.json
node runner.mjs --client node-fetch --requests 10000 --rounds 5 --concurrency 32 --output report-node-fetch.json
```

Use `--only supacloud-bun-native-compiled,supacloud-bun-native-aot,supacloud-elysia-bun,hono-bun,gin-go`
for a focused ablation run. The report is a relative framework-overhead signal,
excluding database, TLS, network, authentication, logging and domain workloads.

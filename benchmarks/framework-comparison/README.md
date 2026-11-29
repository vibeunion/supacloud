# Framework comparison benchmark

This benchmark compares the same small HTTP contract across SupaCloud and
native mainstream framework installations:

- SupaCloud's compiled application adapter on Elysia 2/Bun;
- Express on Node;
- Fastify on Node;
- NestJS on Express;
- NestJS on the native Node adapter (`@nestjs/platform-node`).
- Gin on Go 1.27.

It also records native Elysia 2/Bun with the same TypeBox contracts and Gin on
Go 1.27 with binding validation. Every adapter in the comparison validates the
same request contract; an unvalidated bare transport baseline is excluded.

The server contract is deliberately small so the result isolates routing,
JSON serialization, path parameter matching and JSON body parsing. Every
adapter runs in its own child process. A Go `net/http` load generator drives
all adapters over loopback with keep-alive, the same concurrency and request
count. Adapter order is shuffled with a recorded seed and scenario order is
rotated. SupaCloud uses the release-tagged local
`@supacloud/elysia` package, so its compiler/runtime path is measured rather
than a hand-written Elysia route. The contract baseline validates params and
body with equivalent schemas: Elysia/SupaCloud use native route schemas,
Fastify uses JSON Schema/Ajv, Express/Nest use TypeBox middleware/pipes, and
Gin uses Go binding validator tags.
No framework is allowed to skip validation in the contract comparison.

Run locally after installing Bun, Node 24 and Go 1.27:

```sh
for package in contracts delivery commands db compiler app elysia; do
  (cd "packages/$package" && bun install --frozen-lockfile && bun run build)
done
cd benchmarks/framework-comparison
bun install --frozen-lockfile
node runner.mjs --requests 10000 --rounds 10 --concurrency 32 --output report.json
```

The Go client is the default when Go is available; pass `--client node` to use
the original single-process Node `fetch` client. The Node client is useful as a
sanity check but saturates before the servers do on a multi-core host, so do not
use it for release comparisons.

The benchmark uses compiler-generated route execution plans: direct routes call
the Elysia-decoded context without a SupaCloud input envelope, while complex
routes use the positional SupaCloud invoker. It provides an `x-request-id`
header, matching the Edge Runtime request boundary.

Use `--request-id-mode generated` to measure the fallback UUID path separately.
Use `--only supacloud-elysia-bun,elysia-native-contract-bun` for a focused
ablation or profiler run.
Use `--normalize false` to measure the strict, non-normalizing validation path;
this changes validation semantics (extra properties are not filtered), so treat
it as an A/B experiment rather than a default.
Use `--include-baseline` to add the unvalidated `Bun.serve` transport baseline;
it is excluded from the fastest-native comparison.
Use `--seed` to reproduce an adapter order.
Use `--duration 6s` to run each round for a fixed time instead of a fixed
request count; this is more stable once adapters exceed tens of thousands of
requests per second.

To inspect where request time goes, profile one Bun adapter and write a Bun CPU
profile in markdown:

```sh
node profile.mjs --adapter supacloud-elysia-bun --scenario json-body --requests 50000 --concurrency 64 --output profile.md
```

The profiler uses the same Go load generator and `--normalize` switch. Use at
least 50,000 requests so startup and route compilation do not dominate the
sample set.

Use `--phases` instead of the CPU profile to install lifecycle hooks and print
the average time spent in route lookup + parse/validate, handler, response
serialization and after-response work. The hooks add overhead, so use the
output for proportions rather than absolute latency:

The phase averages include the load generator's warmup, so compare phases
within one run rather than treating them as cold-start measurements.

```sh
node profile.mjs --adapter supacloud-elysia-bun --scenario json-body --requests 50000 --concurrency 64 --phases
```

The command writes `report.json` and `report.md`. The defaults are intended for
CI. Use at least 10 rounds and compare the reported median and median absolute
deviation (MAD); use a smaller request count only for a smoke test and do not
compare smoke-test numbers with the normal CI report. Server CPU is sampled from
the adapter process tree and can exceed 100% on multi-threaded runtimes such as
Go.

The report is a relative framework-overhead signal, not a production capacity
claim. It excludes database, TLS, network, authentication, logging and real
application work. Keep the runtime versions, runner image and benchmark
configuration fixed when comparing releases. Treat a change as meaningful only
after repeated runs on the same runner show a stable direction; the workflow
does not fail on a single noisy regression.

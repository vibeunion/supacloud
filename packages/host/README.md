# @supacloud/host

Zero-framework native `Bun.serve` runtime host for `@supacloud/compiler` modules.

## Highlights

- **Zero framework or runtime codegen dependencies**: zero `elysia`, zero `exact-mirror`, and zero `new Function()` or `eval()` closures, compatible with `bun build --compile --aot --trim` and `verifyZeroEvalEdgeBundle`.
- **Full AOT execution pipeline**: executes compiler-emitted `directInvokerFast`, static HTTP `params` / `query` coercing decoders (`route.decoders`), static TypeBox validators (`route.validators` / `job.validators`), and single-pass JSON response serializers (`route.serializers`).
- **Complete host mounts & governance**: native `createHttpPolicySuite` (`authenticated`, `tenant`, `permission`, `rateLimit`, `cache`, `bodyLimit`), OpenAPI & GraphQL `documentation`, Terminus `/health/live` & `/health/ready` `healthProbes`, W3C `traceparent` + OTLP `telemetry`, `createModelHost`, `createLiteDevHost`, `createMemorySandbox`, and `createWorker`.
- **Zero-Elysia contract schema builder (`t`)**: `import { t, type Static, type UnwrapSchema } from "@supacloud/host"` provides `Type.*` plus `t.Numeric`, `t.IntegerString`, `t.BooleanString`, `t.ArrayString`, `t.ObjectString`, `t.NumericEnum`, `t.Nullable`, `t.MaybeEmpty`, and `t.UnionEnum` backed directly by `typebox`.

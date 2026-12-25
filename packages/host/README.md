# @supacloud/host

Default zero-Elysia native `Bun.serve` runtime host (`hostTarget: "bun-native"`) for applications compiled with `@supacloud/compiler`.

See the [Application Framework & Native Host Guide](../../docs/application-framework.md) and [Static AOP Specification](../../docs/architecture/static-aop.md) for end-to-end architecture and governance rules.

## Key Capabilities

- **Zero-eval & AOT friendly**: No `elysia` dependency, no `new Function()` or `eval()`, and no runtime `Proxy` reflection—validated for Bun standalone `--compile --bytecode --trim` (JSC FTL JIT) and `--compile --aot --trim` builds under `verifyZeroEval`.
- **Monomorphic AOT execution**: Dispatches compiler-emitted `directInvokerFast`, static HTTP `params` / `query` coercing decoders (`route.decoders`), static TypeBox validators (`route.validators` / `job.validators`), and single-pass JSON response serializers (`route.serializers`).
- **Built-in HTTP policy & observability mounts**: Native `createHttpPolicySuite` (`authenticated`, `tenant`, `permission`, `rateLimit`, `cache`, `bodyLimit`), OpenAPI 3.1 & GraphQL `documentation`, Terminus `/health/live` & `/health/ready` `healthProbes`, W3C `traceparent` + OTLP `telemetry`, `createModelHost`, `createLiteDevHost`, `createMemorySandbox`, and `createWorker`.
- **Native TypeBox contract builder (`t`)**: `import { t, type Static, type UnwrapSchema } from "@supacloud/host"` provides `Type.*` plus `t.Numeric`, `t.IntegerString`, `t.BooleanString`, `t.ArrayString`, `t.ObjectString`, `t.NumericEnum`, `t.Nullable`, `t.MaybeEmpty`, and `t.UnionEnum`.

## Minimal Composition Root

```ts
import { createApplication } from "@supacloud/host";
import { createCompiledModules } from "./generated/application";

export default createApplication({
  name: "orders-api",
  modules: createCompiledModules(),
  deps: {},
});
```

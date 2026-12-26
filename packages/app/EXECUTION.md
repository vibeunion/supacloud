# Portable application execution / 独立应用执行管线

`@supacloud/app/execution` is an opt-in, transport-neutral entry point. It does not
load Elysia, Angular, TypeBox or a reflection container. Existing compiler-emitted
`aspectPipeline` functions and the `@supacloud/elysia` root API remain supported.
This is an additive migration path, not a replacement compiler or a new DI framework.

## Keep the two boundaries separate

| Boundary | Responsibility |
| --- | --- |
| Elysia native Plugin / Macro / lifecycle | HTTP validation, HTTP context extraction, rate limits, response mapping and access telemetry |
| Application execution | Authorization and project binding, receipt replay, transaction boundaries, command audit, module/command aspects |
| Durable adapters and scheduler | Persistent receipts, atomic database work, external-effect reconciliation, explicitly configured retry policies |

Elysia stays pinned to **`2.0.0-rc.9`** in the adapter. Use Elysia 2 object-style
`.macro({ ... })`, `derive` rather than `resolve`, string hook scopes such as
`"plugin"`, and `.post(path, options, handler)`. Do not copy 1.x lifecycle APIs.
There is deliberately no replacement HTTP abstraction or decorator dependency.

## Reuse one application executor

```ts
import {
  createCommandPipeline,
  type CommandPipelineGovernance,
} from '@supacloud/app/execution'
import { createApplication } from '@supacloud/elysia'

// Construct these ports at the composition root. The authorizer must verify
// the principal and project binding for every call, including receipt replays.
// Database/receipt/audit ports must supply the declared durable semantics.
export function wireApplication(
  ports: CommandPipelineGovernance,
  modules: Parameters<typeof createApplication>[0]['modules'],
) {
  const execute = createCommandPipeline(ports)
  const http = createApplication({ modules, commandExecutor: execute })
  return { http, execute }
}
```

Use **either** the existing `commandGovernance` convenience wiring **or** a complete
portable `commandExecutor` like this. Do not pass both for the same governance
policy: the host composes them, which would apply authorization/audit twice.
The `commandExecutor` extension is already inside the HTTP command boundary;
compiled module and command aspects run only after its authorization succeeds.

A non-HTTP caller can reuse the same executor without manufacturing a Request:

```ts
const result = await execute({
  command: {
    name: 'orders.update',
    permission: 'orders:write',
    transaction: 'required',
    idempotency: 'required',
    audit: 'orders.update',
  },
  input: { body: input, params: {}, query: {} },
  requestContext: verifiedExecutionContext,
  services,
}, () => updateOrder(input))
```

`verifiedExecutionContext` must come from a trusted verifier/resolver or a
validated durable job envelope. Never promote a client-supplied project header
to authority. The pipeline requires an authorizer; it does not invent identity,
project ownership, permissions or persistence. Adapt HTTP-only ports that read
`invocation.request` before using them with jobs.

## Explicit aspects, no service-method interception

```ts
import { composeAspects } from '@supacloud/app/execution'

const aspects = composeAspects(
  async (context, next) => {
    // Explicit application behavior; no Elysia Context is required.
    const result = await next()
    return result
  },
)

const result = await aspects({ kind: 'job', name: 'reconcile', input }, handler)
```

The first aspect is outermost. This function is compatible with an existing
hand-authored compiled descriptor's `aspectPipeline` slot. Compiler-generated
pipelines are retained; there is no runtime discovery, registration or weaving.
For commands, put aspects inside the authorized handler continuation, not around
the complete executor. Calling a raw service method is still a raw call: it does
not magically acquire governance. Route every governed entry through the executor.

Use `defineOperationAspect` from `/core` or `/execution` for operation-specific
types. Its literal `kind` and `name`, input/result validators and explicit
capability selector define the callback contract. The callback receives only
`kind`, `name`, a deep-readonly input copy and selected capabilities. Validators
are trusted narrowing boundaries; the result validator must return the same
value/reference, not transform it. The compiler accepts a direct named variable
initialized by this factory, without a runtime registry.

Command aspects must call `next` once to return successfully, propagate downstream
failure and return the same result. Returning without `next`, replacing its result,
or catching a repeated-continuation error cannot produce success. Results are
recursively frozen data: plain objects, arrays and primitives. Convert Date,
Response, custom instances, accessors and cyclic objects before this boundary.
Typed inputs are cloned and frozen; explicitly selected service capabilities
remain trusted ports. This is not a JavaScript security sandbox.

Route/job aspects retain short-circuit and mapping semantics. For an HTTP route
explicitly bound to a Command, an enclosing integrity guard also checks the route
aspect chain against its handler result. Handler-owned durable commands put
business aspects inside their transaction; outer HTTP formatting is separate.

## Compile framework features instead of adding a runtime framework

SupaCloud follows Micronaut for compile-time AOP/DI architecture, NestJS for
feature module organization, and Angular for DI semantics. Its own declarations
target the existing Elysia host and static factories. It does not accept
those frameworks' decorators or provide their full runtime compatibility.
The generated execution plan is inspection metadata; the request path uses the
already generated invokers and pipelines, without reflection, `Proxy`, or runtime
pointcut discovery.

| Framework feature | Compile-time representation | Elysia/runtime boundary |
| --- | --- | --- |
| Nest module/provider graph | `ApplicationGraph`, topological module order, static provider factories | Elysia receives compiled module descriptors |
| Nest controller/decorator routes | compiled route descriptor and direct invoker | Elysia plugin registers routes and lifecycle hooks |
| Nest guard / Adonis middleware | explicit HTTP policy declarations and command permissions | native Elysia hooks and authorization adapters |
| Nest interceptor / Adonis hooks | module, route, command, and job `around(context, next)` aspects | one generated pipeline call |
| Nest pipes / Adonis validators | input/output schemas and parameter transforms | Elysia validates and maps the HTTP value |
| Nest exception filters | declared response/error contracts | adapter error mapper and Elysia `onError` handle runtime errors |
| Nest lifecycle hooks / Adonis boot hooks | generated initialize/destroy plans | application startup and teardown |
| Nest custom providers | constructor-injection factory, value/factory/existing provider descriptors | Elysia composition root supplies external tokens |
| Nest jobs / Adonis queues | compiled job descriptor with scope, timeout, attempts and idempotency | durable scheduler owns delivery and retry |

The compiler may reject an incomplete declaration, but it must not claim runtime
success. Authorization, transaction commits, receipt replay, external effects,
and queue delivery remain runtime adapter responsibilities. This keeps the
compiler strict about structure while production truth stays in durable boundaries.

Angular supplies DI semantics for the runtime application API. Compiled server
factories use explicit constructor calls without an injector on the HTTP path.
The compiled environment scopes have no Angular element-injector tree; `@Host()`
does not introduce a DOM boundary. Angular Router metadata such as `canMatch` is
not automatically executable by the Elysia adapter. Use its supported HTTP policy
contract for HTTP checks and the command executor for business authorization.

Validation, generated factories and manifests share one static dependency resolver.
Public module re-exports preserve origin identity; ambiguous imports fail compilation.
Modifiers are parameter-specific: Optional returns null for missing bindings,
Self stays in the current scope, and SkipSelf starts at its parent. Required external
bindings must be own properties and fail immediately if absent. Application providers
cannot depend on request/job providers, and request/job cannot depend on each other.
Cross-module scoped borrowing is rejected; share application ports and explicit data.
Multi contributions complete in declaration order before consumers, aliases preserve
identity, and repeated destruction runs owned hooks once. See the supported
[DI profile and migration](../../docs/architecture/static-aop.md#已实施的静态服务端-di-语义).

Generated modules also contain a static `registerRoutes(register)` callback. The
Elysia adapter requires this callback for modules with HTTP routes and does not
fall back to traversing `controllers[].routes[]`. If a custom descriptor reports
`COMPILED_ROUTE_REGISTRATION_REQUIRED`, upgrade compiler and adapter together and
recompile. See the [route registration migration](../elysia/README.md#static-route-registration-migration).

## Versioned compilation contract

`app.manifest.json.executionPlan` version 1 records provider scopes and edges,
ordered initialization and destruction, resolved module boundary rules, route
registration and lifecycle hooks, Effect declarations, and command adapter
requirements including conditional RPC branches. `renderApplication()` also
returns the typed `executionPlan` for in-process tooling. Module and route arrays
retain factory initialization and registration order. The inspection/context
pack and manifest use the same execution-stage calculation.

Routes with an explicit command binding have `commandBoundary: "route"`.
Feature routes that invoke a command inside their handler have
`commandBoundary: "handler"`; their HTTP stages do not claim that authorization
wraps the entire handler. Elysia host options can add hooks or force a pipeline.
Guards and resolvers recorded as metadata do not become executable HTTP hooks.

Delivery rendering calls `validateExecutionManifest(plan, commandCapabilities)`
before bundling. Supply explicit permission, transaction, audit and idempotency
capabilities, including named RPC adapters and external reconciliation. Missing
capabilities fail closed. This API consumes a compiler-produced typed plan;
external JSON needs its own input validation. These checks validate declarations,
not database reachability, successful transactions or durable audit persistence.

### Command boundary migration (`SC4029`)

The analyzer rejects typed raw `@Command` method access outside its governed
boundary, including method extraction and destructuring. The check runs on
incremental analysis too, and `writeOnError` cannot emit a bypassing application.
Use a route explicitly bound to that command, an `executeCompiledCommand`
handler with a literal command name, or a durable facade whose method only
forwards to a readonly `createTransactionalCommand`, `createTypeBoxTransactionalCommand`
(from `@supacloud/commands/typebox`) or `createExternalCommand`
executor. Import aliases are supported; matching a method name alone is not
proof of governance. Ordinary ungoverned service calls are unaffected.

This is a conservative check of typed class method and callable field references within the compiled
source root. It is not whole-program information-flow verification: structural
type erasure, dynamic JavaScript, external packages and reflection cannot be
proven safe by this check. Durable adapter tests and runtime authorization remain
required. Keep raw business implementations private to the governed boundary.

## Execution guarantees and limits

Authorization always runs before receipt lookup/replay and before business
aspects. Missing declared transaction, idempotency or audit adapters fail closed.
RPC adapters must advertise each required capability; inherited registry keys
are not accepted. Storage adapters, not the aspect system, implement atomicity.
Declare adapter capabilities with `defineCommandCapabilities` so the TypeScript
boundary distinguishes database and external effects. External adapters cannot
claim database transactions; the runtime helper repeats this guard for dynamic
configuration.

The standard order is authorization, idempotency, transaction, handler, success
audit, transaction completion, then receipt completion. Success audit is awaited
inside the transaction. Failure audit is awaited after the failure; if it also
fails, an `AggregateError` retains both failures and the original cause. An HTTP
response, HTTP `afterResponse` callback or telemetry event is not a durable audit.

Each `next()` is single-use and closes when its owning middleware settles. An
unawaited in-flight continuation is drained and rejected, so the caller cannot
release its outer scope while already-started work is still running. Middleware
must still return or await `next()` before committing or releasing its own
resources. These guards cannot undo a commit performed by an incorrect adapter.

There is no automatic retry, cancellation, exactly-once guarantee or distributed
transaction here. A database rollback cannot undo an external effect. Ambiguous
external outcomes must go through the existing durable command/recovery boundary,
not a second call to `next()`. Stream consumption is also outside a handler's
settled promise unless the application explicitly includes it in that promise.

`onExecution` / `ExecutionObserver` remains best-effort metadata-only telemetry.
Observers cannot change the result. Request bodies, credentials, results and error
objects are not emitted. The Elysia adapter re-exports the same portable telemetry
implementation while retaining its previous import paths.

## Verification

```sh
bun run scripts/build-command-dependencies.ts elysia
cd packages/elysia
bun install --frozen-lockfile
bun run typecheck
bun run typecheck:test
bun run test:conformance
```

`test:conformance` includes the native Elysia 2 Macro integration, compiled-command
integration, portable execution behavioral tests and dependency-free bundle test.
Existing adapter and compiler suites should also pass before merging.

## 中文实施边界

本次新增可直接调用的应用层执行入口，并复用现有 `commandExecutor` 和编译产物契约。
应用执行入口不依赖 Elysia；Elysia 2 只处理 HTTP 宿主职责。没有引入 Nestelia、
反射容器或新的装饰器框架，也没有改写现有编译器生成链。

事务、幂等、审计、项目身份绑定仍由明确配置的适配器和授权器负责；它们不是自动获得的能力。
现有使用 `commandGovernance` 的应用不会被自动迁移。需要跨 HTTP、任务、Workflow 复用时，
在组合根创建同一份 portable executor，并确保所有业务入口调用它。

## Default Host & Standalone Binary Baseline (2026-12)

- **Primary Default Host & Pure `bun-native` Tiered Governance**: `@supacloud/compiler` defaults `hostTarget` to `"bun-native"` (`@supacloud/host`, zero-Elysia `Bun.serve({ routes })`) with `omitRuntimeSchemas: true`. Projects select between `aotProfile: "balanced"` (L1 default: static AOT fast paths with warn-only per-route zero-eval `typebox/value` fallback) and `aotProfile: "strict"` (L2 Pure-AOT: `requireStaticAot: true` + `pureAot: true` Stage-1 `--define __SUPACLOUD_PURE_AOT__=true` tree-shaking); configuring `aotProfile` strictly forbids `"elysia"` and `legacyAllowRuntimeEval`.
- **Platform-Controlled Delivery Tiers (`AotDeliveryTier`)**: Canonical source of truth remains Stage-1 `DeliveryObject` (`bundle/index.js + objectId + digest`); Stage-2 `compileDerivedDeliveryBinary` (`supacloud-compiler derive-binary --tier <l1-balanced|l2-strict|l3-native-aot>`) pre-verifies SHA-256 + zero-eval + zero-Elysia + no dynamic `import()` + no native addons before running pinned Bun in an isolated scrubbed temp directory (`l1-balanced`: `--compile --bytecode --trim --format=esm` preserving JSC FTL JIT; `l2-strict`: `--compile --bytecode --trim --format=esm --define __SUPACLOUD_PURE_AOT__=true`; `l3-native-aot`: `--compile --aot --trim --define __SUPACLOUD_PURE_AOT__=true`, same-ABI only).
- **Three-Track Data Plane**: (1) frozen constant `Bun.sql` infrastructure templates (`COMMAND_LEDGER_SQL`, `BUN_SESSION_SQL`, `PGMQ_SQL`) inside `@supacloud/db` (`DATABASE_PREPARE=false` supported for PgBouncer transaction pooling); (2) standard `@supabase/supabase-js` CRUD via Rust `data-gateway` / Postrust + PostgreSQL RLS (PG19 baseline with PG18 compatibility); (3) server-side complex `@Command` via `@supacloud/db-zenstack` (`BunPostgresDialect`, sole ZenStack adapter, explicit `BUN_SQL_CURSOR_STREAMING_UNSUPPORTED` boundary).

### AOT Fast-Path, pureAot Tree-Shaking & Single-RTT Session GUCs (Waves A–E)

- **Zero-allocation generated dispatch**: `@supacloud/compiler` emits `inputFields: []` plus `directInvokerZeroArg` / `directInvokerPositional` for eligible routes, auto-promotes undecorated stateless `@Controller` classes without `onDestroy`/`ngOnDestroy`, `@SkipSelf()`, or `REQUEST_CONTEXT`/`request`/`job`-scoped dependencies to `"application"` singleton scope, generates headers decoders that read native `Headers.get()` directly and cookie decoders that extract declared keys from the raw cookie header without allocating a full cookie map, and omits `__scSerJsonStr` for guaranteed JSON-safe string formats/patterns (using a 48-char `charCodeAt` fast scan otherwise and module-level hoisted `ReadonlySet<string>` key whitelists).
- **Zero-Fiber Effect fast path & pre-encoded error frames**: `@supacloud/host` (`runCompiledEffectSyncOrAsync`) evaluates pure `Exit` (`Effect.succeed` / `Effect.fail`) and `Effect.sync` thunks synchronously without Fiber or Promise allocation (falling back to `runCompiledEffect` for async/retried/timed-out programs), binds `responses: { 200: Schema }` serializers onto frozen `STATIC_200_JSON_INIT`, and serves fixed framework errors (`400 PARSE_ERROR`, `400 IDEMPOTENCY_KEY_REQUIRED`, `404 NOT_FOUND`, `422 VALIDATION_ERROR`, `500 RESPONSE_VALIDATION_ERROR`, `500 INTERNAL_ERROR`) from pre-encoded immutable frames.
- **Compile-time client response AOT decoders**: `renderClient` emits `CLIENT_STATIC_RESPONSE_DECODERS` (`WeakMap` binding imported response schemas to inline `__aotClientValidate_*` + `__aotClientSerialize_*` functions) so `decodeResponseSchema` validates clean payloads in O(1) without cloning and strips undeclared properties via compiled serializers while retaining `decodeSchemaValue` fallback for dynamic or `$ref`/`oneOf` schemas.
- **`pureAot` tree-shaking**: `compileStandaloneBunBinary` and `compileDerivedDeliveryBinary` accept `pureAot: true` (`--define __SUPACLOUD_PURE_AOT__=true`) so `@supacloud/host` dead-code-eliminates runtime TypeBox `HasCodec`, `Value.Check`, and `Value.Clean` fallbacks; `compileSupacloudCompilerBinary` emits a standalone `supacloudc` CLI with the default `--compile --bytecode --trim --format=esm` profile.
- **Host fast paths & cluster**: `@supacloud/host` uses frozen route constants, synchronous ultra-zero-arg dispatch, positional fast dispatch, native `request.json()` parsing for JSON bodies, optional `freezeAspectResults` (default `false`), prebuilt immutable `staticRoutes`, and `BunNativeServeOptions.reusePort`. `startBunNativeCluster` supervises multi-worker `Bun.Worker` clusters sharing sockets via Linux `SO_REUSEPORT` (single worker on macOS/Windows unless `forceMultiWorker`).
- **Single-RTT database session context & atomic CTE command ledger**: `BUN_SESSION_SQL.setSessionContext` / `setReadSessionContext` batch multiple transaction-local `set_config(..., true)` GUCs into one round-trip, `ZENSTACK_SESSION_SQL.setSessionContext` batches `statement_timeout` + `request.jwt.claims`, `COMMAND_LEDGER_SQL.insertReceiptWithAudit` and `COMMAND_LEDGER_SQL.insertAndCompleteAudit` collapse receipt + audit persistence from 3 SQL round-trips into 1 atomic PostgreSQL CTE statement, and `createCompiledReadQuery` pre-admits static read SQL for optional direct AOT JSON row serialization without ORM hydration.

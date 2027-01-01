# @supacloud/app

Angular-style application metadata for SupaCloud applications: modules, DI
tokens, providers, scopes, controllers and commands.

New business modules use **`@supacloud/app/core`** for metadata and contracts.
The package root remains a compatibility aggregate; it also exports runtime and
frontend helpers, so it is not a metadata-only import. Decorators attach metadata to classes; the
SupaCloud compiler (`@supacloud/compiler`) reads that metadata from source,
validates the dependency graph and generates plain static factories — there is
no runtime reflection and no `reflect-metadata` dependency.

## Default and compatibility surfaces

`/core` exposes modules, providers, controllers, commands, jobs and route contracts.
It does not export UI routing, Forms, Signals, HTTP clients or runtime bootstrap.
Its metadata/DI still uses the existing Angular integration; this is not a new
DI engine or a claim of zero Angular dependencies.

Existing root, `/browser`, `/http`, `/reactive`, `/rxjs` and `/angular` consumers
continue to work. They are explicit integrations, not prerequisites for a new
SupaCloud business module. Do not expand the root with new frontend capabilities.
Frontend applications use their chosen framework and `@supacloud/js`; application
contracts belong to generated clients, not a second HTTP/session implementation.
Remove compatibility exports only after a separately reviewed consumer migration
and a breaking release. No existing exports are removed here.

## Legacy browser runtime

The `/browser-compat` subpath is an optional, side-effect-free install entry for
managed browsers older than the APIs bundled dependencies may use:

- `URL.canParse` (Chromium 120+)
- `AbortSignal.any` (Chromium 116+)
- `crypto.randomUUID` (secure contexts)

Bundled TypeBox currently calls `URL.canParse` while compiling schemas, so a
Chromium 115 client can fail while decoding a valid response even though the
network request succeeded. Import the compat entry first and install the
baseline before mounting the application:

```ts
import { installBrowserCompatPolyfills } from "@supacloud/app/browser-compat";

const report = installBrowserCompatPolyfills();
// { ready: [...], polyfilled: [...], unavailable: [...] }
```

Design rules:

- feature detection only, never user-agent sniffing;
- every installer is idempotent and only fills a missing function;
- native implementations are never replaced;
- the report distinguishes native, newly polyfilled, and unavailable APIs;
- `AbortSignal.any` validates its input sequence and propagates the first abort
  reason;
- `crypto.randomUUID` uses `getRandomValues` and never falls back to
  `Math.random`.

The installer accepts optional `url`, `abortSignal`, and `crypto` targets for
tests or non-global realms. Ordinary applications call it with no arguments.
The module is opt-in: root and `/browser` behavior is unchanged, and modern
browsers see no effect. Products should still declare their minimum browser
baseline and run a smoke test against that baseline.

## Module format

This package is **ESM-only**: `.js` files use `"type": "module"`. Existing
package-name imports and the `/browser`, `/contracts` and `/execution` subpaths
are unchanged; there is no separate `dist/index.cjs` or `exports.require` build.
CommonJS callers should migrate to asynchronous `import('@supacloud/app')`.
Removing the old CJS implementation is a breaking compatibility change, not a
promise that synchronous `require()` works on every runtime. See the
[ESM package policy and migration guide](../../docs/compatibility-and-deprecation-policy.md).

## Architectural Advantages vs. NestJS, AdonisJS, Elysia & Fastify

`@supacloud/app` keeps the modular ergonomics of NestJS and Angular (`@Module`, `@Controller`, `@Injectable`, `@Command`) while eliminating runtime reflection, IoC container overhead, and runtime `new Function` codegen through `@supacloud/compiler` and `crates/app-compiler`:

- **Zero-Container Static DI & 8-Tier Metalama Fabrics**: Scope leaks (`SC1002`), dependency cycles (`SC1001`), and cross-slice imports (`SC1003`) fail at build time rather than startup or first request (unlike NestJS `reflect-metadata` or AdonisJS runtime IoC).
- **100% Zero-Eval Native AOT**: Static TypeBox `Code()` validators and `O(K)` single-pass trusted-JSON response serializers run under `--disallow-code-generation-from-strings=strict` and Stage-2 Native AOT—whereas Elysia's `TypeCompiler` and Fastify's `ajv` / `fast-json-stringify` synthesize functions via runtime `new Function(...)`.
- **Beyond-`.ts` Zero-Disk Imports & Compile-Time SQL Plan Gate**: TypeScript 7.1 `contentMapper` + Rust Oxc directly import `.zmodel`, `.linq` (`groupBy`/`having`/keyset cursors), `.logdef` (`Symbol.dispose`), `.read.sql`, and `.graphql`, enforcing PostgreSQL 19 `FORCE RLS` (`SC4235`) and `SC4255` B-tree composite-index + PGlite `EXPLAIN` verification before code merges.

See [SupaCloud vs. NestJS, AdonisJS, Elysia, Fastify & .NET / Metalama](../../docs/framework-comparison.md#5-deep-dive-aop-capability-matrix--five-framework-side-by-side-syntax-comparison) for the 10-dimension architecture breakdown, 16-dimension AOP capability matrix, and 5-framework side-by-side syntax comparison.

## Zero-configuration start

For a complete runnable project, use `supacloud app init --root ./orders --name orders`,
then `bun install`, `bun run check` and `bun run dev` inside `orders`.
The minimal template includes `@supacloud/compiler`, `@supacloud/host` (zero-Elysia native `Bun.serve`), Effect, environment isolation and a health test
without combining the three packages into a runtime dependency.

The smallest application can contain only a controller:

```ts
import { Controller, Get } from "@supacloud/app/core";

@Controller("/health")
export class HealthController {
  @Get("/ping")
  ping() {
    return { ok: true };
  }
}
```

Run `bunx supacloud-compiler compile` from the project root. The compiler
discovers the controller under `src/`, writes artifacts to `generated/`, and
enables strict checks by default. A module, provider, database client, or
command governance configuration is only needed when the application uses
that capability.

`defineFeatureSpec` preserves literal state/event types and rejects transition
endpoints outside `states` at type-check time. `FeatureState<typeof spec>` and
`FeatureEvent<typeof spec>` expose those unions to application code. Runtime
assertions and authoritative database checks are still required for external input.

`@supacloud/app/runtime` delegates to Angular's public `@angular/core` APIs
through a small compatibility adapter. The package root, `@supacloud/app/core`,
and `@supacloud/app/http` do not import `@angular/core`. SupaCloud decorators
retain module/compiler metadata, while production application factories remain
compiler-generated and reflection-free.

## Frontend Release Discovery

Browser applications can enable zero-configuration update handling with one
call:

```ts
import { watchFrontendRelease } from "@supacloud/app/browser";

const watcher = watchFrontendRelease();
// watcher.stop() on application teardown
```

The watcher reads `/.well-known/supacloud-frontend-release` with `cache:
"no-store"`, keeps the first observed `release_id` as its baseline, and handles
each later change once. By default (`autoReload: "safe"`):

- hidden tabs reload immediately;
- visible tabs reload after 30 seconds without activity, but only when no
  editable control is focused and no modal, unsaved or busy marker is present;
- `dialog[open]`, `[aria-modal="true"]`, `[data-supacloud-unsaved="true"]` and
  `[data-supacloud-busy="true"]` defer the reload.

It also dispatches `supacloud:frontend-update-available` on `window` and accepts
an optional `onUpdate` callback for custom banners. Set `autoReload: "never"` to
disable automatic reload entirely.

## Runtime Boundary

Existing DI helpers delegate `InjectionToken`, `inject()`, and `DestroyRef` to
Angular public APIs. That compatibility layer is frozen: do not extend it with
Forms, signals, HttpClient, or new injector examples, and do not describe it as
the way new server routes are wired. Compiled server factories call constructors
directly. SupaCloud does not reimplement Angular's DI mechanisms.

SupaCloud still owns the application model that Angular does not define:
`Module`, `Scope`, provider descriptors, controllers, commands, jobs, route
metadata, static aspects, `ApplicationGraph` and compiler diagnostics. Use
SupaCloud decorators for these semantics; they are compiler input, not Angular
decorator aliases.

## Static AOP

Use one `around(context, next)` function for cross-cutting behavior at the
module, route, command, or job boundary:

```ts
import { Module, type Aspect } from "@supacloud/app";

// A minimal pass-through: await/return the single continuation.
export const operationAspect: Aspect = async (_context, next) => await next();

@Module({ name: "case", aspects: [operationAspect] })
export class CaseModule {}
```

Declare aspects in an array literal of directly resolvable function identifiers.
The compiler rejects nonliteral arrays, spread expressions, strings and call
expressions in that declaration. Dynamic pointcuts, Proxy interception and
runtime aspect registration are not supported. Angular provides the compatibility DI
runtime; compiled factories use direct constructor calls. Aspects are SupaCloud
compiler metadata and generated execution order. Durable business audit belongs
inside the Command transaction; do not add an independent audit write after
`next()`. Use the existing execution observer for best-effort telemetry.

For operation-specific types, declare a named `defineOperationAspect({ kind,
name, input, result, capabilities }, callback)` using literal kind/name and
trusted validators/selectors, then reference it in `aspects`. The callback gets
immutable input, typed results and only selected capabilities. Command pipelines
reject fabricated success, result replacement, swallowed downstream failures and
reused continuations; results must be plain data. See [execution contracts](EXECUTION.md#explicit-aspects-no-service-method-interception)
for transport behavior and limits.

See the [feature development guide](../../docs/application-framework.md),
[static AOP decision](../../docs/architecture/static-aop.md), and
[Metalama ceiling governance](../../docs/architecture/metalama-alignment.md) for ownership,
framework references, and the five frozen architectural ceilings.

### 8-Tier Fabric Cascade, Architecture-as-Code & Two-Tier `{hashTag}` Caching

- **8-Tier Fabrics & Static DI Aspects**: Compose cross-cutting policies deterministically across `defaultAspects < project fabric < transitiveModuleFabric < moduleFabric < controllerFabric < inherited < @Controller < operation` using `defineModuleFabric`, `defineTransitiveModuleFabric`, `defineControllerFabric`, and `defineInjectableAspectFactory` (ordered via `order: { before, after }` `SC4034` and guarded via `eligibility` `SC4035` and `conflictsWith` `SC4053`).
- **Architecture-as-Code Decorators**: Govern inbound visibility with `@Internal({ allowModules?, allowTags?, allowBoundaries?, allowReferenceKinds? })` (`SC4257`), restrict cross-module `extends` / `implements` while allowing constructor DI with `@Closed()` (`SC4258`), enforce deep immutability with `@Immutable()` (`SC4256`), and scope experimental APIs virally with `@Experimental()` (`SC4039`).
- **Named `CachingProfile`, Two-Tier `L1+L2` & `pgredis` `{hashTag}` Co-Location**: Bind `profileReadCacheAspect({ profile })` (`SC4056`) to `createCachingProfileRegistry`, front distributed L2 with `createLayeredReadCacheStore` (default `readPreference: "prefer-primary"`), and co-locate data keys + `tag:<tag>` sets in one CRC16 slot via `createPgRedisCacheStore(client, { clusterHashTag })` (see [pgredis-runtime.md](../../docs/pgredis-runtime.md#21-named-cachingprofile-two-tier-l1l2-fail-open-caching--clusterhashtag-slot-co-location)).

### Command Runtime Contract

`@supacloud/app` defines the framework-neutral `CommandRuntimeGovernance`
contract. It describes authorization, idempotency, transaction, audit, and
named RPC adapter ports without implementing persistence. Server adapters such
as `@supacloud/host` bind those ports to the existing durable command runtime;
the receipt, audit record, and domain mutation remain owned by that adapter's
transaction. Applications should implement one governance boundary rather
than adding a second receipt or audit ledger in an aspect.

```ts
import {
  Command,
  Controller,
  Inject,
  Injectable,
  InjectionToken,
  Module,
  Post,
} from "@supacloud/app";

export const CASE_REPOSITORY = new InjectionToken<CaseRepository>("case.repository");

@Injectable()
export class CaseService {
  constructor(
    @Inject(CASE_REPOSITORY) private readonly repository: CaseRepository,
  ) {}
}

@Command({ name: "case.accept", permission: "case.accept", transaction: "required" })
export class AcceptCaseCommand {
  constructor(private readonly cases: CaseService) {}
}

@Controller("/cases")
export class CaseController {
  constructor(private readonly acceptCase: AcceptCaseCommand) {}

  @Post("/:caseId/accept", { body: CaseAcceptInput })
  accept() {
    return this.acceptCase.execute();
  }
}

@Module({
  name: "case",
  providers: [
    CaseService,
    { provide: CASE_REPOSITORY, useClass: CaseRepository },
    AcceptCaseCommand,
  ],
  controllers: [CaseController],
  exports: [CaseService],
})
export class CaseModule {}
```

Adapters can make their boundary capabilities explicit with
`defineCommandCapabilities`. The generic form keeps TypeScript honest: an
`external` adapter may not advertise `transaction: true`, while a `database`
adapter can opt into transaction support. The runtime check still protects
configuration loaded from JSON or other dynamic sources.

```ts
import { defineCommandCapabilities } from "@supacloud/app";

const databaseCapabilities = defineCommandCapabilities({
  boundary: "database",
  transaction: true,
});

const externalCapabilities = defineCommandCapabilities({
  boundary: "external",
  transaction: false,
});
```

## Scopes

| Scope | Lifetime | May depend on |
|---|---|---|
| `application` (default) | whole function instance | `application` only |
| `request` | one HTTP request | `application`, `request` |
| `job` | one background task | `application`, `job` |

The compiler rejects scope violations (e.g. an `application` provider
depending on a `request` provider) at build time.

## Bun process lifetime

`bootstrapBun` owns the process injector. `createApplication` does not accept
an `injector` field. Pass compiled modules and host adapters instead:

```ts
import { createHost } from "@supacloud/host";

const app = createApplication({
  modules,
  deps,
  requestContext,
});
const server = Bun.serve({ fetch: app.fetch, port: 3000 });
```

Request identity is the `requestContext` factory on `ApplicationOptions`.
Compiled factories construct services directly. Do not add a new injector
example or pass an Angular injector into `createApplication`.

The static AOP and Angular-style DI contracts in this package are frozen.
`@supacloud/app` and `@supacloud/app/core` do not import `@angular/core`.
Do not add Forms, signals, HttpClient, or runtime pointcuts.

## Migration: Angular injector adapter

`inject`, `createEnvironmentInjector`, `bootstrapBun`, `TestBed`,
`provideHttpClient`, and the `HttpClient` that calls `inject()` moved off the
package root and off `@supacloud/app/http`. Import them from
`@supacloud/app/runtime`. That module loads `@angular/core`.
`@angular/core` is an optional peer: install it only when you import the runtime.

`@supacloud/app/http` keeps headers, params, context, interceptor functions,
and feature objects (`withFetch`, `withInterceptors`,
`withRequestsMadeViaParent`). It does not import `@angular/core`.

```ts
import {
  bootstrapBun,
  createEnvironmentInjector,
  inject,
} from "@supacloud/app/runtime";
```

There is no root re-export. A root re-export would load `@angular/core` into
every `@supacloud/app` import.

`@supacloud/app/angular` and `@supacloud/app/rxjs` stay separate browser
entries so they do not load `node:async_hooks`.
`@supacloud/app/pending-work` is the Angular-free work registry that used to
ship from `@supacloud/app/runtime`.

`runInTransactionContext` is an existing compatibility helper. The database
adapter owns commit, rollback, and connection closure.

## Built-in Tokens

- `DB_CLIENT` — Platform database / ZModel client (`application` scope).
- `REQUEST_CONTEXT` — HTTP request context (`request` scope).
- `JOB_CONTEXT` — Background job execution context (`job` scope).

## Non-decorator usage

`defineModule(options)` produces the same metadata as `@Module(options)` and
can be used where decorators are not enabled.

## Feature Slices and State Machines

`defineFeatureSlice` is an explicit, colocated feature slice entrypoint. It compiles
into a standard `ApplicationGraph` module without bypassing provider, route, command,
or module-boundary governance rules:

```ts
import { defineFeatureSlice, defineFeatureSpec } from "@supacloud/app";

export const caseSpec = defineFeatureSpec({
  name: "case",
  states: ["draft", "accepted", "rejected"],
  transitions: {
    accept: {
      from: "draft",
      to: "accepted",
      permission: "case.accept",
      command: "AcceptCaseCommand",
    },
  },
});

export const CaseFeature = defineFeatureSlice({
  name: "case",
  tags: ["type:feature", "scope:case"],
  spec: caseSpec,
  providers: [AcceptCaseCommand],
  controllers: [CaseController],
});
```

The compiler validates that feature states, commands, permissions, and transactions
remain synchronized and detects architectural drift at build time.

## Validated HTTP Contracts

Browser applications should import the browser-safe HTTP surface from
`@supacloud/app/browser`. The root `@supacloud/app` entrypoint includes the
Bun/Node DI runtime and is intended for server applications.

```ts
import { HttpClient, HttpContractError, type HttpContract } from "@supacloud/app/browser";
```

`HttpClient.execute(contract, input, options?)` infers input and result types from
`HttpContract` decoders. Each decoder accepts `unknown` and must reject invalid
values. TypeBox or an application decoder can be used for validation.

```ts
import type { HttpContract } from "@supacloud/app";

const saveItem: HttpContract<{ name: string }, { id: string }> = {
  input: decodeItemInput,
  result: decodeItemReceipt,
  request: (input) => ({ method: "POST", url: "/items", body: input }),
};
const receipt = await http.execute(saveItem, { name: "Example" }, {
  headers: { "Idempotency-Key": requestId },
  signal: abortController.signal,
});
```

Input decoding happens before transport. JSON parsing and receipt decoding happen
after transport; invalid/empty successful responses reject with
`HttpContractError` (`boundary: "request" | "response"`), without decoder causes or
payloads. HTTP errors remain `HttpErrorResponse`. Contract execution does not
retry; existing interceptors still control transport and must not replay an
unknown-result write. Raw JSON methods return `unknown` and no longer accept
caller-supplied result generics. Text, Blob and full Response modes have precise
overloads; use `execute` to obtain a checked business result.

`FormControl<T>` values now include `null`, and optional injection includes
`undefined`. See [type safety and migration](../../docs/application-framework.md) for the
strict configurations, consumer checks and remaining coverage boundaries.

### Schema-first route contracts

Use `defineRouteContract` to keep request and response schemas together. The
same contract can be referenced by a route decorator, a handler type and the
generated client:

```ts
import { defineRouteContract, type RouteHandler } from "@supacloud/app";
import { Type } from "typebox";

export const ItemBody = Type.Object({ name: Type.String() });
export const ItemHeaders = Type.Object({ authorization: Type.String() });
export const ItemCookie = Type.Object({ session: Type.String() });
export const ItemCreated = Type.Object({ id: Type.String() });
export const ItemConflict = Type.Object({ conflict: Type.Boolean() });

const itemRoute = defineRouteContract({
  body: ItemBody,
  headers: ItemHeaders,
  cookie: ItemCookie,
  responses: {
    201: ItemCreated,
    409: ItemConflict,
  },
});

type CreateItemHandler = RouteHandler<typeof itemRoute>;
// @Post("/", itemRoute) is analyzed by the compiler as the same contract.
```

For functional handlers, `defineRouteHandler` makes the contract the only
generic source and contextually types the callback. `defineTypedRoute` keeps the
same handler and contract together for adapters that accept an object:

```ts
import { defineRouteHandler, defineTypedRoute } from "@supacloud/app";

const createItem = defineRouteHandler(itemRoute, ({ body, headers, cookie }) => ({
  id: `${headers.authorization}:${cookie.session}:${body.name}`,
}));

const binding = defineTypedRoute(itemRoute, createItem);
```

The class-method form remains explicit (`RouteHandler<typeof contract>` or
`RouteHandlerInput`/`RouteHandlerOutput`). TypeScript decorators do not change a
method's parameter type, so the compiler treats the decorator contract as the
runtime/documentation source while the handler annotation is the type-level
binding.

`headers`, `cookie` and `responses` are now first-class route fields. The
`@Cookie()` parameter decorator binds a decoded cookie value to a positional
handler argument. New code should use `responses: { 200: Schema }` (or the
actual status map) instead of the legacy single `response: Schema` field.
The compiler currently accepts `response` as a migration bridge, but it is not
part of the long-term contract and may be removed in the next breaking release.
See the [route contract migration guide](../../docs/compatibility-and-deprecation-policy.md).

### Authoritative Command Confirmation

Use the independent `@supacloud/contracts` package for `createAuthoritativeCommandClient`.
`@supacloud/app/contracts` is now a thin migration re-export.
Use it when a successful write acknowledgement does not prove the intended
resource state. The existing `createContractCommandClient` entry remains
available for response-first confirmation.

```ts
import { createAuthoritativeCommandClient } from "@supacloud/contracts/client";
import {
  decodeUpdate,
  decodeAcknowledgement,
  decodeWebhookState,
} from "./webhook-contracts";
import { adminApi } from "./admin-api";

const updateWebhook = createAuthoritativeCommandClient({
  input: decodeUpdate,
  acknowledgement: decodeAcknowledgement,
  authority: decodeWebhookState,
  matches: (input, state) =>
    input.id === state.id && input.enabled === state.enabled,
}, {
  send: (input) => adminApi.updateWebhook(input),
  lookup: (input) => adminApi.getWebhook(input.id),
});

const outcome = await updateWebhook({ id: "webhook-1", enabled: true });
// Only outcome.status === "confirmed" supplies outcome.authority.
```

The input decoder accepts untrusted data and supplies the typed input to both
transport methods. Acknowledgement and authority decoders operate on their own
raw network results, never on each other's transformed values. The default
`confirmation: "lookup"` performs one write and at most one automatic lookup,
even after a valid acknowledgement. Failed lookups are not retried. Each
invocation has independent state.

The optional third argument `{ confirmation: "response" }` allows the raw
write response to confirm the operation, but only after it passes both the
acknowledgement and authority decoders and the domain matcher. An invalid or
mismatched response falls back to one lookup.

Outcomes are discriminated by `status`:

- `invalid`: input validation failed before any transport call.
- `denied`: `isDefinitiveWriteFailure` explicitly classified a send rejection.
- `confirmed`: validated authority matches the intended state.
- `unknown`: no matching authority was obtained; this never permits a retry.

`diagnostics` contains fixed stage/code pairs, without exception messages,
payloads, tokens or URLs. Acknowledgements are either `unavailable` or
`validated` with a typed value. Domain schemas still own redaction of returned
business data. No HTTP status, including 401/403/409, proves denial by default.
Decoder, matcher and lookup failures never enter write-denial classification.
The legacy client now applies its denial classifier only to send failures too.

This is state confirmation, not durable server receipts, transactional audit,
or cross-client exactly-once execution. The transport must itself prevent
hidden write replay. Domain version matching, page disposal, durable locks,
pagination completeness and manual recovery remain application responsibilities.
Installing `@supacloud/contracts` alone does not install Angular or the app package.
Use `@supacloud/app-svelte` for Svelte lifecycle binding. The app package itself
continues to install its declared Angular DI dependency.
See [the architecture and migration guide](../../docs/approval-durable.md).

### HTTP Replay Safety

`HttpClient` now defaults writes (including PUT and DELETE) to one call to its
configured fetch transport. Its final send boundary blocks repeated interceptor
calls with `HttpReplayError` (`code: "HTTP_REPLAY_BLOCKED"`), including an
authentication interceptor's attempt to resend after a 401. Token acquisition
before the initial send is unchanged. Read authentication refresh remains
available; `replay: { mode: "never" }` disables repeat sends for reads too.

`createRetryInterceptor(maxRetries, delayMs)` retries only transient HTTP
408/429/500/502/503/504 responses or non-abort transport exceptions, and only
for GET/HEAD/OPTIONS by default. It does not refresh authentication or retry
401/403 responses. Cancellation stops retries and interrupts backoff. Existing
call sites that relied on retrying every method/status must adopt an explicit
policy rather than silently retaining that behavior.

Only opt in after the server implements durable, appropriately scoped
idempotency and rejects reuse of a key with different operation input:

```ts
await http.post("/commands/update", input, {
  replay: { mode: "idempotent", idempotencyKey: operationId },
});
```

The key is sent as `Idempotency-Key` and must contain 1-200 ASCII letters,
digits, dots, underscores, colons or hyphens. A header alone does not authorize
replay. Conflicting keys are rejected before sending. Opted-in requests require
an immutable body (serialized JSON/text, Blob or no body); FormData, streams,
URLSearchParams and binary views must not be blindly replayed. Subsequent sends
must retain the same method, URL, body, key and non-Authorization headers.
The server must still authorize every attempt and scope receipts to the actor
and tenant; a refreshed bearer token alone is not proof of the same identity.

Native fetch redirects are disabled for writes and requests with an explicit
replay policy, preventing a 307/308 from resending outside the interceptor
pipeline. Use the final API URL. These guards cannot govern retries hidden
inside a custom fetch implementation, a service worker, proxy or remote service.
An SSO client that internally resends requests must be adapted to expose token
acquisition separately and use a single-attempt transport. A blocked replay or
aborted request does not mean the server rolled back the first write.

The regression acceptance scenarios for this first migration stage are:

```gherkin
Scenario: Acknowledgement is not authority
  Given a write returns a valid acknowledgement
  When the required authority lookup fails
  Then the outcome is unknown and no second write or lookup is sent

Scenario: Post-commit authentication failure
  Given the server applies the write and then returns 401
  When an authentication interceptor tries to resend the default write
  Then the second send is blocked and a matching authority lookup can confirm the result

Scenario: Explicitly idempotent replay
  Given the server implements durable idempotency and the caller opts in with an operation key
  When a transient response triggers retry
  Then every send retains its key, target, payload and request preconditions

Scenario: Cancellation during backoff
  Given a read is waiting to retry
  When the caller aborts its signal
  Then backoff stops and no further request is sent
```

These tests include a local HTTP server counting actual requests and a browser
bundle dependency-graph check. They are not authenticated customer acceptance,
proof of lower production incident rates, or a completed module migration.

## Default reactive support

RxJS is provided by default. See [Reactive development](REACTIVE.md) for the
`/reactive` entry, SDK compatibility, cancellation and durable-output boundaries.
Ordinary Promise APIs and non-reactive entrypoints are unchanged.
### Event streams and cancellation

`createApplicationEventStream` is the framework-neutral RxJS boundary for
application events and streaming work. HTTP handlers, command executors and
transaction callbacks keep their Promise-based contracts; only event consumers
opt into Observable composition. Governed subscriptions serialize async
handlers, honor an `AbortSignal`, isolate handler failures through `onError`,
and apply a bounded queue (`error` by default, or explicit
`drop-oldest`/`drop-newest`).

```ts
import { createApplicationEventStream } from "@supacloud/app";

const events = createApplicationEventStream<{ type: "case.updated"; id: string }>();
const subscription = events.subscribe(async event => {
  await notifySearchIndex(event.id);
}, { signal: request.signal });

await events.publish({ type: "case.updated", id: caseId });
await events.close();
```

Use `observable` only for read-only RxJS composition. Use `subscribe` when
backpressure, cancellation and error isolation are part of the application
contract. The package publishes ESM entrypoints for Bun/Node consumers;
platform SDK calls remain ordinary Promise-based JavaScript.

### Legacy framework-neutral signals and layered configuration

New applications use async/await for one result and RxJS for event composition.
`@supacloud/app/angular` is frozen compatibility for an existing Angular host.
Do not add Forms, signals, HttpClient, or new injector examples.
The root APIs below are retained for compatibility with existing applications.

`signal`, `computed`, `linkedSignal` and `effect` remain callable and
framework-neutral. Signals expose an optional invalidation subscription for
small local integrations; `effect` can be bound to a `DestroyRef` so request,
job or application teardown stops it deterministically. `InjectionToken` and
`provideConfig` keep configuration typed and layerable: a child injector can
override a token without mutating its parent.

# Edge Runtime Guide

SupaCloud Edge Functions uses **Bun + Elysia Worker Thread Pool** as the runtime.

By default, the runtime runs in **embedded mode** under `supacloud.service` together with the Management API. A standalone `supacloud-edge-runtime.service` is also available for **external mode**, but the two modes are mutually exclusive and must not own the configured Edge Runtime port at the same time (default: `9005`).

## Architecture

```
SupaCloud (:9090)             Edge Runtime (EDGE_RUNTIME_PORT, default :9005)
├── Management API       ←──  supacloud.service (default, embedded mode)
├── SSE Log Stream (/logs/stream)
├── WebSocket (/ws/tasks)     ├── Elysia Server
└── Static Assets (ETag/304)  ├── Worker Thread Pool (4 threads, fixed ~80MB)
                              ├── Bun-native function loader
                              ├── Isolated runtime sandbox
                              └── /preheat endpoint (import ahead of the request)

Pingap Gateway (Admin API-driven):
  Automatic HTTPS, security headers, route JSON publishing, CORS, rate limiting
  /api/*        → :9090 (Management API)
  /functions/*  → :9090, then Edge Runtime if that listener refuses the connection
  /realtime/*   → :9090 (Management API websocket proxy; not part of the brief-outage SLO)
```

## Runtime Ownership

SupaCloud supports two deployment modes for the Bun Edge Runtime:

| Mode | Owner | Default | Notes |
|------|-------|---------|-------|
| `embedded` | `supacloud.service` | Yes | Management API starts the Edge Runtime child process itself. |
| `external` | `supacloud-edge-runtime.service` | No | Use only when you explicitly want a separate systemd unit. |

The shared Edge Runtime, whether embedded in `supacloud.service` or run as the external unit, is one process and one trust domain. Functions from every project share that process. `limits.max_heap_bytes` is a soft completion-time heap budget. It is not a sandbox, and it does not give each project its own process or cgroup. Hard multi-tenant isolation would require a separate runtime process and cgroup per project. This runtime does not do that.

Set the mode through `EDGE_RUNTIME_MODE` in `/etc/supabase/management-api.env`.

Important:
- `embedded` is the installer default.
- `external` should only be enabled if you intentionally run a dedicated `supacloud-edge-runtime.service`.
- Do **not** run both modes at once; they will compete for `EDGE_RUNTIME_PORT` (default: `9005`).

### Function CORS

`EDGE_FUNCTIONS_CORS_MODE` selects who owns CORS for all public Function routes:

- `auto` (default): Management API/Pingap handles Function preflight and response
  CORS with `Access-Control-Allow-Origin: *`, matching Supabase's browser-facing
  Function default. It does not grant credentialed cross-origin requests, and it
  does not change JWT or application authorization.
- `function`: forward `OPTIONS` and preserve Function responses without adding
  CORS headers. Existing Function allow-lists remain unchanged.
- `permissive`: handle `OPTIONS` for existing Functions with `204`, allow any
  origin (`Access-Control-Allow-Origin: *`), and allow the preflight's requested
  headers. Actual responses, including JWT failures, receive the same policy.
  Function-specific origin/method/header restrictions are overridden; custom
  exposed headers are retained.

For embedded mode, set `EDGE_FUNCTIONS_CORS_MODE=permissive` in the Management
API service environment. For external mode, set it in the Edge Runtime service
environment. Restart the owning service after changing it. The setting applies
only to public Function routes, not internal control, REST, Auth, or Storage.
Use `auto` to restore the default platform-managed wildcard behavior, or
`function` to restore Function-owned CORS.

Permissive mode does not skip JWT verification or application authorization.
It does not support cross-origin cookie credentials and removes
`Access-Control-Allow-Credentials` to keep the wildcard response valid.

## Performance

| Metric | Value |
|--------|-------|
| Memory (200 functions) | About 140MB in an old local sample, not a capacity or density measurement |
| Cold start (no preheat) | Milliseconds of import work on a warm host; not a production SLO |
| Cold start (with preheat) | Skips the module import when the LRU entry is still resident. Not a guaranteed 0ms start |
| Port | `EDGE_RUNTIME_PORT` (default: `9005`) |

### Function Preheating

After deploying a function, SupaCloud pre-imports the module into the Worker Thread Pool's LRU cache so a later request can skip that import while the entry remains resident. A miss, worker retirement, or process restart still pays the import. Preheat is not an unconditional 0ms cold start.

```
Deploy flow:
  1. Bun.build() bundles source → .js
  2. invalidateCache() clears old version
  3. POST /preheat/:ref/:slug → Worker imports module ahead of time
  4. A later request reuses the warm LRU entry and skips the import. This is not a guaranteed 0ms start.
```

### Activation Artifact Integrity

Canonical activations identify an immutable `index.<digest-prefix>.js` artifact
and record its full SHA-256 digest in the activation authority. The runtime
checks that digest before evaluating the Function module; it does not fall back
to the mutable legacy `index.js` path when attested authority is present.

Attested imports currently require Linux. On Linux, the runtime holds the
trusted directory chain and artifact file descriptors, then imports through
`/proc/self/fd` so the evaluated module is the same inode that was verified.
On macOS and Windows, the Edge Runtime binary can still start and run legacy,
non-attested Functions. Loading an authoritative attested activation fails
closed with `Attested Function imports require Linux descriptor binding`
before the module loader evaluates user code. Production hosts that serve
canonical activations must therefore run Linux.

## Application Lifecycle Proposal

Request drain and Worker retirement do not by themselves guarantee that an
application's `destroy()` hook is awaited. The proposed opt-in module contract,
tenant-isolation requirements and acceptance plan are documented in
[Explicit Edge Function Application Lifecycle](./edge-function-lifecycle-proposal.md).
That document is a proposal, not a supported runtime API.

## AOT / Zero-Eval vs. Bytecode Host Runtime Boundary

SupaCloud enforces a strict split between **generated tenant/application artifacts** (100% zero-eval AOT/FTL JIT compatible) and **isolated host loader workers** (bytecode-only host runtime):

- **Generated Edge Function & Application Delivery Bundles (100% Zero-Eval)**:
  - All Function bundling entrypoints (`@supacloud/compiler` `bundleEdgeFunction` / `bundle-edge`, `@supacloud/cli` `bundleEdgeFunction`, and `supacloud-edge-runtime bundle-function`) enforce `verifyZeroEval: true` by default (`--legacy-allow-eval` requires an explicit opt-out and stamps `legacyEvalOptOut: true` into artifact/receipt metadata).
  - All Application Delivery bundles (`@supacloud/compiler` `bundleDeliveryObject`) enforce `disallowEval: true` by default regardless of adapter/host (`legacyAllowRuntimeEval: true` requires explicit opt-out and writes `bundle/legacy-eval-opt-out.json`).
  - Generated bundles must not emit `eval`, `new Function` / bare `Function(...)`, `node:vm`, dynamic `import(...)`, `bun:ffi`, `process.dlopen`, or runtime prototype monkey patching.
- **Edge Runtime HTTP Router & CLI (`cli.ts` + `server.ts`, Zero-Eval Static Wiring)**:
  - `packages/edge-runtime/cli.ts` statically imports `startEdgeRuntimeServer()` from `packages/edge-runtime/server.ts` with zero dynamic `import(...)`, ensuring `--version` and `bundle-function` execute without spawning worker threads, creating runtime directories, or binding network ports, and allowing the HTTP router/CLI control plane to pass zero-eval bundle verification.
- **Isolated Tenant-Loader Workers & Sandbox (`worker-executor.ts`, `standalone-worker.ts`, `runtime-sandbox.ts`, Bytecode-Only Host Runtime)**:
  - `worker-executor.ts` and `standalone-worker.ts` run strictly as **bytecode-only host runtime** worker entrypoints (`--compile --bytecode`) whose sole dynamic `await import(...)` loads SHA-256-attested tenant Function bundles at dispatch time.
  - `runtime-sandbox.ts` runs strictly inside the isolate worker process before user module evaluation to apply Linux `seccomp`/`landlock` native FFI filters (`bun:ffi`) and global capability lockdown (`globalThis.Bun`, `process`, `fetch` egress policy). These host-sandbox primitives are never bundled into generated Function or Application artifacts.

## Dependency Management

**Edge Runtime dependencies** (`@supacloud/host` etc.) are declared in `packages/edge-runtime/package.json`.

The CLI/server entrypoint is `packages/edge-runtime/cli.ts` (which invokes `startEdgeRuntimeServer()` from `packages/edge-runtime/server.ts`). Production Release installs render the standalone unit with `/usr/local/bin/supacloud-edge-runtime`; Bun source mode is available only when local installation is explicitly selected with `SUPACLOUD_SETUP_ARTIFACT_MODE=local`.

**User function dependencies** are bundled with Bun during deployment:
- `npm:xxx` — Bun native support
- Local and package imports — resolved by `Bun.build()` with default zero-eval verification

## Outbound HTTPS Trust

Edge Runtime release assets are native `supacloud-edge-runtime` binaries, not
Node.js processes. `NODE_TLS_REJECT_UNAUTHORIZED=0` is therefore not the
supported control surface for user function `fetch()` calls.

For private/self-signed services, prefer adding the issuing CA:

```bash
# Host-level CA bundle, read by supacloud-edge-runtime.service through /etc/supabase/edge-runtime.env
SUPACLOUD_EDGE_TLS_CA_FILE=/etc/supacloud/edge-runtime/ca.pem

# Or project/function-level inline PEM through Edge Function secrets
SUPACLOUD_EDGE_TLS_CA='-----BEGIN CERTIFICATE-----...'
```

If compatibility requires fully bypassing certificate verification, set the
explicit dangerous switch:

```bash
SUPACLOUD_EDGE_TLS_INSECURE_SKIP_VERIFY=true
```

The bypass is scoped to HTTPS `fetch()` calls inside Edge Function workers. It
does not disable TLS verification for the Management API, Pingap, tenant
PostgREST/GoTrue services, or other host processes.

## Trusted Egress Origins

Project egress policies can restrict outbound `fetch()` calls by allowlist,
deny list, port, and private-address range. That protects tenants by default,
but it also blocks legitimate platform integrations that live on a private
network with a non-standard port — for example an on-premise LIMS, an internal
object-storage gateway, or a lab instrument API.

Platform operators can declare additional trusted egress origins at the host
level. Trusted origins bypass the project egress port check, private-address
block, deny list, and allowlist, matching the semantics of the platform
built-in trusted origins (`SUPABASE_URL`, `SUPACLOUD_INTERNAL_REST_URL`, and
the loopback S3 endpoint):

```bash
# /etc/supabase/edge-runtime.env — comma-separated list of full origins
SUPACLOUD_EDGE_TRUSTED_EGRESS_ORIGINS="https://192.168.1.16:9000,http://10.0.0.5:8080"
```

Each entry must be a full `http://` or `https://` origin. Paths, usernames,
and passwords are ignored. Malformed entries are skipped so a typo does not
break dispatch.

This variable is read only from the host process environment and is resolved
in the main process before being passed to workers. Tenants cannot widen their
own egress surface by setting the same variable in project env. Combine it
with `SUPACLOUD_EDGE_TLS_CA` / `SUPACLOUD_EDGE_TLS_CA_FILE` (preferred) or
`SUPACLOUD_EDGE_TLS_INSECURE_SKIP_VERIFY` when the internal service uses a
self-signed certificate, so no loopback reverse proxy or iptables redirect is
required.

## Function Examples

```typescript
// Option A: Bare handler (zero deps)
export default (req: Request) => new Response("hello");

// Option B: Elysia (recommended for multi-route functions)
import { Elysia } from "elysia";
export default new Elysia()
  .get("/", () => "hello")
  .get("/users/:id", ({ params }) => ({ id: params.id }));

// Option C: Hono (first-class Fetch profile)
import { Hono } from "hono";
export default new Hono().get("/", (c) => c.text("hello"));

// Option D: SvelteKit API-only
// Configure @supacloud/function-adapter/sveltekit-adapter in the Vite sveltekit plugin.
// It emits a Fetch handler for +server.ts routes and hooks.server.
```

Framework router instances expose a `routes` collection plus `handle()` or
`fetch()`. First-class adapters can also expose explicit
`__supacloud: { routeAware: true }` metadata. SupaCloud gives those routers a
function-local URL so public requests map as follows:

```text
/functions/v1/catalog                 -> /
/functions/v1/catalog/users/42?full=1 -> /users/42?full=1
```

This avoids hard-coding the deployed function slug into Elysia or Hono route
definitions. Plain functions and Supabase-style `{ fetch(request) {} }` exports
continue to receive the original public URL for compatibility. Edge Functions
must export a handler or router instance; do not call `.listen()` or bind a
TCP/UDP port inside a function.

### Framework profiles

Function configuration accepts `framework: "fetch" | "elysia" | "hono" |
"sveltekit-function"`. Omitted values remain `fetch` for legacy compatibility.
The `sveltekit-function` profile is API-only: page routes, prerendered output,
static assets, server asset reads, instrumentation, and listeners are
rejected by the SupaCloud adapter. Complete SvelteKit SSR apps should use
Frontend Hosting with `framework: "sveltekit"`.

CLI scaffolding is available locally through the `edge_functions` tool:

```text
edge_functions scaffold --slug catalog --framework hono
edge_functions scaffold --slug api --framework sveltekit-function --path ./api
```

## SDK Compatibility

### Function Manifest v2

Each Function may declare a runtime profile alongside `verify_jwt` and
`framework`. It may also opt into a host-generated Bun bytecode cache with
`bytecode: "off" | "auto" | "required"`. The profile is persisted with the
activation and is rechecked by the runtime before dispatch:

```json
{
  "framework": "hono",
  "bytecode": "auto",
  "capabilities": {
    "secrets": ["STRIPE_SECRET_KEY"],
    "outbound_hosts": ["api.stripe.com"],
    "bindings": ["pgredis"],
    "background": true
  },
  "limits": {
    "timeout_ms": 30000,
    "max_request_body_bytes": 1048576,
    "max_response_body_bytes": 4194304,
    "wait_until_timeout_ms": 60000,
    "max_heap_bytes": 268435456
  }
}
```

`max_heap_bytes` overrides the host's default completion-time Worker heap budget
for this Function (1 byte through 512 MiB). It is enforced during preheat and
after execution; a preheat over budget fails with a structured
`EDGE_WORKER_HEAP_BUDGET_EXCEEDED` diagnostic instead of attesting a Worker that
would be discarded immediately. It is a soft completion-time control, not a
hard allocation sandbox, and does not change the aggregate host cgroup limit.

`secrets` is an allow-list for injected tenant secrets. Legacy injection
otherwise continues, but `APP_*_DATABASE_URL` belongs to the Function that names
it in `secrets`; an undeclared connection string is not injected during
preheat or execution. Trusted Functions that also need the project data plane
can declare `bindings: ["project_api"]` to receive the project URL, anon key,
service-role key and configured internal REST/image endpoints without inheriting
control-plane or JWT signing secrets. A service-role key bypasses project RLS;
do not grant this binding to untrusted Functions. `outbound_hosts` restricts
HTTPS and HTTP `fetch()` destinations by hostname. `pgredis` is separately
enabled through `bindings`.
`bytecode` is `off` by default. In `auto` mode, the Edge Runtime generates a
paired `index.js`/`index.js.jsc` artifact during preheat and falls back to the
published JavaScript when Bun bytecode generation is unsupported. In
`required` mode, preheat fails unless the pair can be generated and dispatch
never compiles on the request path. The original Function artifact remains the
release authority; tenants cannot upload or select a `.jsc` sidecar.

The derived cache is isolated by Function path, source digest, Bun version and
revision, operating system, architecture, and build settings. A Bun/runtime
upgrade or source change therefore generates a new pair. Modules that depend on
path-sensitive `import.meta` values, top-level await, or external imports that
are not already part of the server-side bundle stay on ordinary JavaScript in
`auto` mode. Compiler macros are disabled during preheat so tenant code cannot
execute in the host; use `required` only for Functions whose final artifact is known to
be compatible with Bun bytecode.
`background: false` rejects `EdgeRuntime.waitUntil()` for that Function;
omitting it preserves legacy behavior. Limits are upper-bounded by the host
policy, so a Function cannot raise the runtime-wide maximum. A timed-out
`waitUntil` execution retires its worker to prevent leaked tenant state.

This is a host capability and resource contract, not a claim of hard process
isolation: Functions in the same project still share the configured Worker
Pool. Use separate runtime processes or systemd/cgroup boundaries when hard
memory or CPU isolation is required.

### Memory Pressure Recovery

Foreground and background workers default to `smol` mode. Override each pool
with `EDGE_FOREGROUND_WORKER_SMOL` or `EDGE_BACKGROUND_WORKER_SMOL`; the legacy
`WORKER_SMOL` setting is the fallback for both. This is a memory/GC policy, not
a hard heap limit or a guarantee of lower peak RSS for every workload.

External-runtime upgrades size the default foreground pool by the lower of
twice the CPU count, 20 workers, and `floor(memoryHighMb * 0.75 / 512)`, with a
minimum of one. The 512 MiB estimate is a sizing heuristic, leaving 25% of the
high limit for the parent process and background pool; it does not enforce
per-worker memory limits. Explicit `SUPACLOUD_EDGE_WORKER_POOL_SIZE` or
`WORKER_POOL_SIZE` settings still override this estimate. SupaCloud writes its
managed capacity policy as the late
`99-supacloud-edge-runtime-capacity.conf` drop-in, so stale lower-numbered
systemd capacity drop-ins from earlier releases cannot override the
memory-bounded defaults. Use the explicit environment settings for a
workload-specific override and validate capacity using the actual function
workload, including module preheating and long-running requests, before
increasing worker counts.

### Request Concurrency

`WORKER_POOL_SIZE` sets the resident warm pool. `EDGE_MAX_FUNCTION_CONCURRENCY`
defaults to that same value, preserving the management API's CPU/memory sizing.
Set a higher ceiling explicitly to overlap more I/O-bound invocations when the
queue fills. Each additional invocation uses a separate worker and heap; this
does not multiplex requests inside a worker. Values below the warm size fail at
startup. Compose also leaves expansion disabled unless explicitly configured.

Surplus workers remain reusable for one idle second, then retire without a
replacement. Memory pressure bypasses that grace for idle workers and retires
busy surplus workers after cleanup. Expansion is disabled during blocked or
recovering admission and after the lifetime recycle budget is reached. Active,
parked, and not-yet-exited retirees together must fit the resident worker ceiling
before expansion. An exiting retiree wakes queued growth; parked workers still
occupy no execution slots.

All retiring workers count toward the concurrent retirement budget, whose default
is `max(2 * configured concurrency, 8)`. Surplus retirements also count toward
`EDGE_MAX_WORKER_REPLACEMENTS_BEFORE_RECYCLE`; repeated burst churn can retain
Bun host memory even after successful worker exits. The retirement age limit
continues to apply. Raising concurrency trades memory for throughput: measure
RSS, CPU, RPS, queue time and p95/p99 under sustained and repeated bursts before
raising it in production. CPU-bound functions may gain little from more workers.

On cgroup v2 hosts, the runtime resolves its membership from `/proc/self/cgroup`
and `/proc/self/mountinfo`. It samples `memory.current`, `memory.high`, and
`memory.events` for that cgroup and its visible ancestors once per second.
Three consecutive samples at or above 90% of a finite `memory.high` trigger
the existing graceful shutdown path with exit code 1. The standalone systemd
unit's `Restart=on-failure` policy can then restart the process. The existing
30-second drain deadline still applies; in-flight work may be interrupted.

The recovery log includes the triggering cgroup, usage, threshold, high-event
counter, and both Worker pools' queue, cache, replacement, and retirement
metrics. Historical high-event counts alone do not cause a restart. Reads do
not overlap, a missing sample resets the consecutive-sample count, and each
runtime instance triggers recovery at most once. Hosts without a readable
cgroup v2 hierarchy or finite high limit do not enable this protection.

This is preventive recovery, not a memory-leak fix or an independent watchdog.
A stalled event loop or sudden allocation spike may prevent timely sampling.
Embedded runtimes share their supervisor's cgroup, and ancestor usage may
include other processes; persistent shared pressure requires operator
investigation rather than repeated manual restarts.

For an incident, first identify the deployed executable or source digest,
effective systemd limits and drop-ins, runtime mode, and Worker pool sizes.
Capture memory counters and pool metrics over time, including before and after
function activation. Current source uses parallel foreground preheating and
per-Worker module caches, so pool size and activation churn are investigation
targets, not proof of a particular customer's memory-growth cause. Do not
infer that a successful retry after restart proves a bundle-size defect.

The Edge Runtime is fully compatible with `supabase.functions.invoke()`:

```typescript
const { data, error } = await supabase.functions.invoke('my-function', {
  body: { name: 'world' },
});
```

### Verified JWT Context

When a request enters the public `/functions/v1/*` path for a function with
`verify_jwt: true`, the Edge Runtime verifies the bearer JWT before dispatch and
exposes its verified subject through
`x-supacloud-jwt-sub`. Any client-supplied value for this header is removed and
replaced by the runtime, so functions may use it as the authenticated user ID
without calling GoTrue `getUser()` again.

The runtime emits this header only when the signed `sub` value is non-empty and
can be represented exactly as an HTTP header value. Otherwise the header stays
absent while the original `Authorization` header remains available.

The original `Authorization` header is preserved. Use that user JWT with a
user-scoped Supabase client so PostgREST applies RLS when loading the local
membership/profile record:

```typescript
const authorization = req.headers.get("authorization");
const userId = req.headers.get("x-supacloud-jwt-sub");

if (!authorization || !userId) {
  return new Response("Unauthorized", { status: 401 });
}

const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  global: { headers: { Authorization: authorization } },
  auth: { autoRefreshToken: false, persistSession: false },
});

const { data: membership, error } = await userClient
  .from("profiles")
  .select("id, username, role")
  .eq("id", userId)
  .maybeSingle();
```

API-key-only requests and raw anon/service-role key bypasses do not receive a
verified subject header. Authorization roles should come from the RLS-protected
membership lookup, not from an unverified client header.

Background dispatch also strips client-supplied values for this header. It does
not currently inject a subject because queued execution may outlive the original
JWT validity window; background jobs should persist an already-authorized user
identifier in their trusted task payload instead of treating request headers as
durable identity.

Background invocation uses the same API surface. SupaCloud supports two activation modes:

- server-side per-function `background_routes`

For browser-facing apps, prefer `background_routes` so the request stays free of custom async headers:

```typescript
const { data, error } = await supabase.functions.invoke("my-function/generate", {
  body: { job: "long-running" },
});
```

See [Background Functions](./background-functions.md) for the full execution model, cancellation semantics, and a cancellation-aware example handler.

### Recommended Background Strategy

For production heavy routes, use function config:

```json
{
  "verify_jwt": false,
  "background_routes": [
    "/generate/crop",
    "/generate/matting"
  ]
}
```

With `background_routes`, requests that hit those subpaths will be enqueued even if the browser does not forward custom `x-supacloud-*` headers. This is the recommended model for `supabase-js` clients running behind CDNs, browser caches, or mixed frontend bundle versions.

## Realtime Gateway Model

Browser websocket traffic should enter through the Management API first:

- public route: `/realtime/v1/websocket`
- upstream owner: Management API websocket proxy on `:9090`
- internal upstream: the Rust Realtime gateway on `:4000` (`SUPACLOUD_REALTIME_ENGINE=container` is the explicit Elixir rollback)

Do not route browser websocket traffic straight from Pingap to the Realtime process's `/socket` path. That older topology is prone to:

- tenant host/path mismatches
- wrong upstream rewrite behavior
- websocket handshakes succeeding while channel joins fail against the wrong tenant context

The current supported model is:

```text
browser -> Pingap -> Management API (:9090) -> Realtime upstream
```

The Rust gateway enforces `realtime.messages` RLS for `private` channels, so a
join without a SELECT policy fails closed and an INSERT policy is required to
broadcast or track presence. Database-issued broadcasts (`realtime.send()` /
`realtime.broadcast_changes()`) are polled from `realtime.messages` and
delivered to the same topics. The pinned tenant schema partitions `messages` by
day; tenant bootstrap creates a rolling window and the gateway refreshes it.
The supported and explicitly unsupported surfaces are listed in
[Realtime compatibility scope](realtime-compatibility.md).

## Realtime Tenant Recovery

If a project's Realtime channel fails after install, migration, or manual environment edits, use:

```bash
cd /opt/supacloud/packages/management-api
bun run realtime:reconcile
bun run realtime:reconcile-schema
```

`realtime:reconcile`:

- registers missing tenants
- updates tenant connection metadata
- repairs tenant DB credentials

`realtime:reconcile-schema`:

- ensures the `realtime` schema exists in project databases
- grants required schema/table/sequence/routine privileges
- sets default privileges for future objects
- ensures `public.tasks` is published through `supabase_realtime` with full row images

For new installs, `install.sh` now generates a valid `REALTIME_DB_ENC_KEY`. Older installs that used an invalid key may need a one-time env fix plus the reconciliation commands above.

## Function Contract

The runtime accepts Bun-native standard Web API handlers and framework router
objects. Functions should export one of the following:

| Supported Pattern | Contract |
|----------------|---------------------|
| Default function | `(request, context) => Response` |
| Default `handle()` object | Elysia-style router |
| Default `fetch()` object | Hono-style router |

Deployment rejects a source that still calls `Deno.serve()`, `Deno.env`,
`Deno.readTextFile()` and friends, or imports `https://deno.land/...` / `jsr:`
modules. The error names the offending line and the replacement, so the fix
lands at deploy time instead of on the first request.

## Service Management

```bash
# Check overall platform status
supacloud status

# View platform logs
supacloud logs

# View dedicated runtime logs when external mode is enabled
supacloud logs supacloud-edge-runtime

# Restart the platform entrypoint
systemctl restart supacloud

# Restart standalone runtime only in external mode
systemctl restart supacloud-edge-runtime

# Deploy a function
curl -X POST http://localhost:9090/api/functions/deploy \
  -H "Content-Type: application/json" \
  -d '{"ref":"PROJECT_REF","slug":"hello","code":"export default () => new Response(\"hi\")"}'
```

If you use the default installer path, prefer `supacloud` lifecycle commands for status and logs, and only interact with `supacloud-edge-runtime.service` directly when `EDGE_RUNTIME_MODE=external`.

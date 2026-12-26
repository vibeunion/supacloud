# @supacloud/edge-runtime

Native Bun Worker Thread Pool runtime (`supacloud-edge-runtime`, default `127.0.0.1:9005`) executing synchronous and background Edge Functions for SupaCloud.

See the [Edge Runtime, Background Functions, Schedules & Realtime Guide](../../docs/edge-runtime-guide.md) for deployment modes, Function Manifest v2, async tasks, and Realtime boundaries.

## Architecture & Security Boundary

`@supacloud/edge-runtime` separates the **zero-eval static control router** from **isolated bytecode tenant-loader workers**:

| Module | Role |
| --- | --- |
| `cli.ts` & `server.ts` | Zero-eval static CLI (`--version`, `bundle-function`) and HTTP dispatch server built on `@supacloud/host` and `@supacloud/delivery` |
| `worker-executor.ts` & `standalone-worker.ts` | Bytecode-compiled (`--compile --bytecode`) isolate worker entrypoints that import attested tenant bundles on demand and manage LRU module preheating |
| `runtime-sandbox.ts` | Pre-evaluation isolate lockdown applying Linux `seccomp` / `landlock` filters, `globalThis.Bun` / `process` capability restriction, and outbound `fetch()` egress enforcement |

## Key Invariants

- **Linux `/proc/self/fd` Inode Attestation**: Canonical activations open immutable `index.<digest-prefix>.js` artifacts via `O_NOFOLLOW | O_CLOEXEC`, verify full SHA-256 digests against activation authority, and evaluate through `/proc/self/fd/<fd>` so post-check file swaps fail closed.
- **Zero-Eval Tenant Bundles**: `bundle-function` enforces `verifyZeroEval` by default, rejecting `eval`, `new Function`, `node:vm`, and arbitrary runtime code generation at bundle time.
- **2-Epoch Sliding Compatibility (`[N-1, N]`, `compat_epoch >= 2`)**: Enforces `compat_epoch >= 2` floors (`EDGE_RUNTIME_MIN_COMPAT_EPOCH`) in coordination with `crates/worker-supervisor` and `crates/control-bff` (Epoch 1 and legacy JSON coercion / redirect-error shims are retired).
- **cgroup v2 Memory Pressure Recovery**: Samples `/proc/self/cgroup` `memory.current` and `memory.high` every second, triggering bounded 30-second graceful drain and `Restart=on-failure` recycle after three consecutive samples at `>= 90%` of `memory.high`.

## Environment Controls (`/etc/supabase/edge-runtime.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `EDGE_RUNTIME_PORT` | `9005` | Local loopback listener port (`EDGE_RUNTIME_MODE=external` owns `supacloud-edge-runtime.service`) |
| `WORKER_POOL_SIZE` | Dynamic by CPU/RAM | Resident warm foreground worker count (`EDGE_MAX_FUNCTION_CONCURRENCY` caps burst expansion) |
| `EDGE_FUNCTIONS_CORS_MODE` | `auto` | Public Function CORS policy (`auto` \| `function` \| `permissive`) |
| `SUPACLOUD_EDGE_TLS_CA_FILE` / `SUPACLOUD_EDGE_TLS_CA` | Empty | Custom PEM CA bundle for internal/self-signed HTTPS `fetch()` targets (`NODE_TLS_REJECT_UNAUTHORIZED` is not used) |
| `SUPACLOUD_EDGE_TRUSTED_EGRESS_ORIGINS` | Empty | Comma-separated host-only trusted origins (`https://192.168.1.16:9000`) bypassing per-project private-CIDR/port blocks |

## Local Verification & Standalone Binary Build

```bash
cd packages/edge-runtime
bun run typecheck
bun test
bun run build:linux   # emits supacloud-edge-runtime-linux-{amd64,arm64}
```
